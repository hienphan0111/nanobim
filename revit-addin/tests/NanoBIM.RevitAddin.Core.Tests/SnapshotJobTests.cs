using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class SnapshotJobTests
{
    private const string Key = "DOC-KEY-SENTINEL";
    private static readonly TimeSpan Budget = TimeSpan.FromMilliseconds(50);

    private sealed class MemoryLog : IAdapterLog
    {
        public ConcurrentQueue<string> Lines { get; } = new();
        public void Write(string level, string eventName, string? detail = null) => Lines.Enqueue($"{level}|{eventName}|{detail}");
        public string All => string.Join("\n", Lines);
    }

    private sealed class FakeClock : TimeProvider
    {
        private long _ticks;
        public override long TimestampFrequency => 1000;
        public override long GetTimestamp() => Interlocked.Read(ref _ticks);
        public void AdvanceMs(long ms) => Interlocked.Add(ref _ticks, ms);
    }

    private sealed class FakeDispatcher : IRevitDispatcher
    {
        public int Raises;
        public void Raise() => Interlocked.Increment(ref Raises);
    }

    private sealed class FakeDocs : IDocumentStatusSource
    {
        public DocumentStatus? Status { get; set; } = new(5, true);
        public DocumentStatus? GetStatus(string documentKey) => documentKey == Key ? Status : null;
    }

    private sealed class FakeReader : ISnapshotReader
    {
        public FakeClock? Clock;
        public int MsPerRead;
        public int Count = 3;
        public int PadBytes;
        public Func<int, ReadResult?>? Override;
        public Action<int>? OnRead;
        public string? ResolveFailure;
        public int Reads;
        public HashSet<string> Known { get; } = new() { "ALL_MODEL_MARK" };
        public bool IsKnownBuiltin(string name) => Known.Contains(name);

        public ResolveResult Resolve(JsonObject scope, string documentKey) =>
            ResolveFailure is not null
                ? ResolveResult.Failure(ResolveFailure)
                : ResolveResult.Ok(Enumerable.Range(0, Count).Select(i => "REF-" + i).ToList());

        public ReadResult Read(string elementRef, IReadOnlyList<string> fields)
        {
            var i = int.Parse(elementRef.Substring(4));
            Reads++;
            Clock?.AdvanceMs(MsPerRead);
            OnRead?.Invoke(i);
            if (Override?.Invoke(i) is { } r) return r;
            return ReadResult.Ok(Element(i, PadBytes));
        }
    }

    private sealed class FakeChannel : IAdapterRequestChannel
    {
        public readonly List<(JsonObject Payload, TaskCompletionSource<JsonObject> Reply)> Sent = new();
        public bool AutoReply = true;
        public bool Continue = true;
        public Exception? Throw;
        public event Action? HelloOk { add { } remove { } }

        public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
        {
            Assert.Equal("adapter.snapshotChunk", method);
            var tcs = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (Sent) Sent.Add(((JsonObject)payload.DeepClone(), tcs));
            if (Throw is not null) tcs.SetException(Throw);
            else if (AutoReply) Reply(tcs, Continue);
            return tcs.Task;
        }

        public static void Reply(TaskCompletionSource<JsonObject> tcs, bool cont) =>
            tcs.SetResult(new JsonObject { ["ok"] = true, ["result"] = new JsonObject { ["continue"] = cont } });

        public int Count { get { lock (Sent) return Sent.Count; } }
        public JsonObject Payload(int i) { lock (Sent) return Sent[i].Payload; }
        public void ReplyTo(int i, bool cont = true) { lock (Sent) Reply(Sent[i].Reply, cont); }
    }

    private sealed class FakeSignals : IAdapterLinkSignals
    {
        public event Action<string>? NotificationReceived { add { } remove { } }
        public event Action? PingTick { add { } remove { } }
        public event Action? SessionEnded;
        public void End() => SessionEnded?.Invoke();
    }

    private readonly FakeSignals _signals = new();
    private readonly FakeClock _clock = new();
    private readonly FakeDispatcher _dispatcher = new();
    private readonly FakeDocs _docs = new();
    private readonly FakeReader _reader = new();
    private readonly FakeChannel _channel = new();
    private readonly MemoryLog _log = new();
    private readonly ConcurrentQueue<Guid> _finished = new();
    private readonly RevitWorkQueue _queue;

    public SnapshotJobTests()
    {
        _reader.Clock = _clock;
        _queue = new RevitWorkQueue(_dispatcher, _channel, _reader, _docs, _clock, _log, (id, _) => _finished.Enqueue(id), _signals);
    }

    private static ElementDto Element(int i, int pad) =>
        new("UID-" + i, Key, Array.Empty<string>(), new[] { new ParameterDto("builtin:ALL_MODEL_MARK", new string('x', pad), null) });

    private static WorkItem Work(string kind = "ACTIVE_VIEW", long maxElements = 10000, long maxBytes = 33554432, string[]? fields = null) =>
        new(Guid.Parse("00000000-0000-4000-8000-0000000000c1"), "snapshot.read", Key, 5,
            new JsonObject { ["kind"] = kind, ["elementRefs"] = new JsonArray(), ["includeLinks"] = false, ["scopeHash"] = new string('a', 64) },
            fields ?? new[] { "builtin:ALL_MODEL_MARK" }, maxElements, maxBytes)
        { Generation = 3 };

    private static bool WaitFor(Func<bool> cond)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        while (!cond())
        {
            if (sw.Elapsed > TimeSpan.FromSeconds(5)) return false;
            Thread.Sleep(2);
        }
        return true;
    }

    // Runs slices as the shell would: one per raise, until the job stops raising.
    private void Drive(int max = 1000)
    {
        for (var i = 0; i < max; i++)
        {
            var before = _dispatcher.Raises;
            _queue.RunSlice(Budget);
            if (_finished.Count > 0) return;
            if (!WaitFor(() => _dispatcher.Raises > before || _finished.Count > 0)) return;
        }
    }

    private void Start(WorkItem w)
    {
        _queue.Accept(w);
        Assert.Equal(1, _dispatcher.Raises);
    }

    private JsonObject Final(int i) => (JsonObject)_channel.Payload(i)["final"]!;

    private (string State, JsonObject Cov, long EpochEnd) LastFinal()
    {
        Assert.True(WaitFor(() => _finished.Count == 1), "job did not finish");
        var last = _channel.Payload(_channel.Count - 1);
        var f = (JsonObject)last["final"]!;
        return (f["state"]!.GetValue<string>(), (JsonObject)f["coverage"]!, f["epochEnd"]!.GetValue<long>());
    }

    [Fact]
    public void Budget_limits_each_slice_to_five_reads_and_reraises()
    {
        _reader.MsPerRead = 10;
        _reader.Count = 12;
        Start(Work());
        _queue.RunSlice(Budget);
        Assert.Equal(5, _reader.Reads);
        Assert.Equal(2, _dispatcher.Raises);
        _queue.RunSlice(Budget);
        Assert.Equal(10, _reader.Reads);
        Assert.Equal(3, _dispatcher.Raises);
    }

    [Fact]
    public void Four_hundred_fifty_elements_are_chunked_200_200_50_with_consecutive_seq()
    {
        _reader.Count = 450;
        Start(Work());
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("COMPLETE", state);
        Assert.Equal(3, _channel.Count);
        for (var i = 0; i < 3; i++) Assert.Equal((long)i, _channel.Payload(i)["seq"]!.GetValue<long>());
        Assert.Equal(new[] { 200, 200, 50 }, Enumerable.Range(0, 3).Select(i => ((JsonArray)_channel.Payload(i)["elements"]!).Count));
        Assert.Null(_channel.Payload(0)["final"]);
        Assert.Null(_channel.Payload(1)["final"]);
        Assert.Equal(450L, cov["expected"]!.GetValue<long>());
        Assert.Equal(450L, cov["read"]!.GetValue<long>());
        Assert.Equal(0L, cov["failed"]!.GetValue<long>());
        Assert.Equal(0L, cov["unsupported"]!.GetValue<long>());
        Assert.Equal(Work().WorkId, _finished.Single());
    }

    [Fact]
    public void Large_elements_split_chunks_at_512_KiB()
    {
        _reader.Count = 10;
        _reader.PadBytes = 100 * 1024; // ~5 per chunk
        Start(Work());
        Drive();
        LastFinal();
        Assert.True(_channel.Count >= 2);
        long total = 0;
        for (var i = 0; i < _channel.Count; i++)
        {
            var els = (JsonArray)_channel.Payload(i)["elements"]!;
            Assert.True(System.Text.Encoding.UTF8.GetByteCount(els.ToJsonString()) <= 512 * 1024);
            total += els.Count;
        }
        Assert.Equal(10, total);
        Assert.Equal(5, ((JsonArray)_channel.Payload(0)["elements"]!).Count);
    }

    [Fact]
    public void No_second_chunk_starts_while_a_reply_is_pending()
    {
        _channel.AutoReply = false;
        _reader.Count = 650;
        Start(Work());
        _queue.RunSlice(Budget);
        Assert.True(WaitFor(() => _channel.Count == 1));
        var raises = _dispatcher.Raises;
        _queue.RunSlice(Budget); // reads one more chunk worth, then back-pressure
        Thread.Sleep(50);
        Assert.Equal(1, _channel.Count);
        Assert.True(_reader.Reads <= 400, "read past one buffered chunk");
        Assert.Equal(raises, _dispatcher.Raises); // back-pressure: no re-raise
        _channel.ReplyTo(0);
        Assert.True(WaitFor(() => _dispatcher.Raises > raises), $"re-raise after reply {raises} {_dispatcher.Raises} {_reader.Reads} {_log.All}");
        _queue.RunSlice(Budget);
        Assert.True(WaitFor(() => _channel.Count == 2));
        Assert.Equal(1L, _channel.Payload(1)["seq"]!.GetValue<long>());
    }

    [Fact]
    public void Complete_final_and_job_notifies_poller()
    {
        Start(Work());
        Drive();
        var (state, cov, epochEnd) = LastFinal();
        Assert.Equal("COMPLETE", state);
        Assert.Equal(5, epochEnd);
        Assert.Equal(3L, cov["read"]!.GetValue<long>());
    }

    [Fact]
    public void Epoch_bump_mid_read_is_STALE()
    {
        _reader.MsPerRead = 10;
        _reader.Count = 12;
        _reader.OnRead = i => { if (i == 6) _docs.Status = new DocumentStatus(6, true); };
        Start(Work());
        Drive();
        var (state, cov, epochEnd) = LastFinal();
        Assert.Equal("STALE", state);
        Assert.Equal(6, epochEnd);
        Assert.True(cov["read"]!.GetValue<long>() < 12);
    }

    [Fact]
    public void Partial_at_maxElements()
    {
        _reader.Count = 10;
        Start(Work(maxElements: 4));
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("PARTIAL", state);
        Assert.Equal(4L, cov["read"]!.GetValue<long>());
        Assert.Equal(10L, cov["expected"]!.GetValue<long>());
    }

    [Fact]
    public void Partial_at_maxBytes()
    {
        _reader.Count = 10;
        _reader.PadBytes = 1000;
        Start(Work(maxBytes: 2500));
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("PARTIAL", state);
        Assert.Equal(2L, cov["read"]!.GetValue<long>());
    }

    [Fact]
    public void Partial_with_a_failed_ref()
    {
        _reader.Count = 4;
        _reader.Override = i => i == 2 ? ReadResult.ReadFailure("NOT_FOUND") : null;
        Start(Work());
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("PARTIAL", state);
        Assert.Equal(3L, cov["read"]!.GetValue<long>());
        Assert.Equal(1L, cov["failed"]!.GetValue<long>());
    }

    [Fact]
    public void Element_over_256_KiB_counts_as_failed_and_is_not_emitted()
    {
        _reader.Count = 3;
        _reader.Override = i => i == 1 ? ReadResult.Ok(Element(1, 300 * 1024)) : null;
        Start(Work());
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("PARTIAL", state);
        Assert.Equal(1L, cov["failed"]!.GetValue<long>());
        Assert.Equal(2L, cov["read"]!.GetValue<long>());
        Assert.DoesNotContain("UID-1", string.Join("", Enumerable.Range(0, _channel.Count).Select(i => _channel.Payload(i).ToJsonString())));
    }

    [Fact]
    public void Failed_when_document_closes()
    {
        _reader.MsPerRead = 10;
        _reader.Count = 12;
        _reader.OnRead = i => { if (i == 6) _docs.Status = null; };
        Start(Work());
        Drive();
        Assert.Equal("FAILED", LastFinal().State);
    }

    [Theory]
    [InlineData("ACTIVE_VIEW")]
    [InlineData("SELECTED_ELEMENTS")]
    public void Failed_when_document_not_active(string kind)
    {
        _docs.Status = new DocumentStatus(5, false);
        Start(Work(kind));
        Drive();
        Assert.Equal("FAILED", LastFinal().State);
        Assert.Equal(0, _reader.Reads);
    }

    [Fact]
    public void Explicit_ids_do_not_need_an_active_document()
    {
        _docs.Status = new DocumentStatus(5, false);
        Start(Work("EXPLICIT_IDS"));
        Drive();
        Assert.Equal("COMPLETE", LastFinal().State);
    }

    [Fact]
    public void Unknown_builtin_fails_at_resolve_with_seq_zero_and_no_elements()
    {
        Start(Work(fields: new[] { "builtin:NOT_A_PARAM" }));
        Drive();
        var (state, cov, _) = LastFinal();
        Assert.Equal("FAILED", state);
        Assert.Equal(1, _channel.Count);
        Assert.Equal(0L, _channel.Payload(0)["seq"]!.GetValue<long>());
        Assert.Empty((JsonArray)_channel.Payload(0)["elements"]!);
        Assert.Equal(0, _reader.Reads);
        Assert.Equal(0L, cov["read"]!.GetValue<long>());
    }

    [Fact]
    public void Failed_wins_over_stale()
    {
        _docs.Status = new DocumentStatus(9, false);
        Start(Work());
        Drive();
        Assert.Equal("FAILED", LastFinal().State);
    }

    [Fact]
    public void Resolve_failure_is_FAILED()
    {
        _reader.ResolveFailure = "VIEW_MISMATCH";
        Start(Work());
        Drive();
        Assert.Equal("FAILED", LastFinal().State);
    }

    [Fact]
    public void Continue_false_ends_the_job_failed_without_more_chunks()
    {
        _channel.Continue = false;
        _reader.Count = 650;
        Start(Work());
        Drive();
        Assert.True(WaitFor(() => _finished.Count == 1));
        Thread.Sleep(50);
        Assert.Equal(1, _channel.Count);
        Assert.Null(_channel.Payload(0)["final"]);
        Assert.Contains("snapshot.final|FAILED:AGENT_STOPPED", _log.All);
    }

    [Fact]
    public void Send_failure_ends_the_job_locally_without_retry()
    {
        _channel.Throw = new IOException("broken");
        _reader.Count = 450;
        Start(Work());
        Drive();
        Assert.True(WaitFor(() => _finished.Count == 1));
        Thread.Sleep(50);
        Assert.Equal(1, _channel.Count);
        Assert.Contains("snapshot.chunk_send_failed|IOException", _log.All);
    }

    [Fact]
    public void Throwing_reader_yields_FAILED_final_and_RunSlice_never_throws()
    {
        _reader.Override = i => throw new InvalidOperationException("boom UID-secret");
        Start(Work());
        _queue.RunSlice(Budget);
        Assert.Equal("FAILED", LastFinal().State);
        _queue.RunSlice(Budget); // no job: still fine
    }

    [Fact]
    public void Throwing_dispatcher_does_not_escape_RunSlice()
    {
        var q = new RevitWorkQueue(new ThrowingDispatcherAfterAccept(), _channel, _reader, _docs, _clock, _log, (_, _) => { }, _signals);
        q.Accept(Work());
        q.RunSlice(Budget);
    }

    private sealed class ThrowingDispatcherAfterAccept : IRevitDispatcher
    {
        private int _n;
        public void Raise() { if (_n++ > 0) throw new InvalidOperationException(); }
    }

    [Fact]
    public void Log_holds_no_unique_ids_keys_or_values()
    {
        _reader.PadBytes = 5;
        _reader.Count = 4;
        _reader.Override = i => i == 1 ? ReadResult.ReadFailure("NOT_FOUND") : i == 2 ? throw new InvalidOperationException("UID-2 xxxxx " + Key) : null;
        Start(Work());
        Drive();
        LastFinal();
        var all = _log.All;
        Assert.NotEmpty(all);
        Assert.DoesNotContain("UID-", all);
        Assert.DoesNotContain("REF-", all);
        Assert.DoesNotContain(Key, all);
        Assert.DoesNotContain("xxxxx", all);
    }

    [Fact]
    public void Second_job_while_one_runs_is_rejected()
    {
        Start(Work());
        Assert.Throws<InvalidOperationException>(() => _queue.Accept(Work()));
    }

    private static int ElementSize(int pad) =>
        System.Text.Encoding.UTF8.GetByteCount(System.Text.Json.Nodes.JsonNode.Parse(
            "{\"uniqueId\":\"UID-0\",\"documentKey\":\"" + Key + "\",\"linkInstancePath\":[],\"parameters\":[{\"parameterIdentity\":\"builtin:ALL_MODEL_MARK\",\"value\":\"" + new string('x', pad) + "\"}]}")!.ToJsonString());

    // Two elements of 262143 and (total - 130000) bytes; the chunk's array adds two brackets and one comma.
    private void TwoElementsWithSizeSum(int sum)
    {
        var first = 262143;
        var pads = new[] { first - ElementSize(0), sum - first - ElementSize(0) };
        Assert.Equal(sum, ElementSize(pads[0]) + ElementSize(pads[1]));
        _reader.Count = 2;
        _reader.Override = i => ReadResult.Ok(Element(i, pads[i]));
        Start(Work());
        Drive();
        LastFinal();
    }

    [Fact]
    public void Chunk_boundary_two_elements_that_fit_exactly_share_a_chunk()
    {
        TwoElementsWithSizeSum(512 * 1024 - 3);
        Assert.Equal(1, _channel.Count);
        var els = (JsonArray)_channel.Payload(0)["elements"]!;
        Assert.Equal(2, els.Count);
        Assert.Equal(512 * 1024, System.Text.Encoding.UTF8.GetByteCount(els.ToJsonString()));
    }

    [Fact]
    public void Chunk_boundary_pair_one_byte_over_is_split()
    {
        TwoElementsWithSizeSum(512 * 1024 - 2);
        Assert.Equal(2, _channel.Count);
        Assert.All(Enumerable.Range(0, 2), i => Assert.Single((JsonArray)_channel.Payload(i)["elements"]!));
    }

    [Fact]
    public void Two_256_KiB_elements_are_split_because_of_array_delimiters()
    {
        var pad = 256 * 1024 - ElementSize(0);
        Assert.Equal(256 * 1024, ElementSize(pad));
        _reader.Count = 2;
        _reader.PadBytes = pad;
        Start(Work());
        Drive();
        LastFinal();
        Assert.Equal(2, _channel.Count);
    }

    [Fact]
    public void Epoch_bump_with_a_pending_reply_ends_STALE()
    {
        _channel.AutoReply = false;
        _reader.Count = 650;
        _reader.OnRead = i => { if (i == 100) _docs.Status = new DocumentStatus(6, true); };
        Start(Work());
        _queue.RunSlice(Budget); // chunk 0 goes out, one more chunk is buffered, then back-pressure; the document check runs before waiting
        Assert.True(WaitFor(() => _channel.Count == 1));
        Assert.Equal(400, _reader.Reads);
        _channel.ReplyTo(0);
        Assert.True(WaitFor(() => _channel.Count == 2));
        _channel.ReplyTo(1);
        var (state, cov, epochEnd) = LastFinal();
        Assert.Equal("STALE", state);
        Assert.Equal(6, epochEnd);
        Assert.Equal(400L, cov["read"]!.GetValue<long>());
        Assert.Equal(400, _reader.Reads);
    }

    [Fact]
    public void Reconnect_before_the_first_slice_replaces_the_job_instead_of_throwing()
    {
        Start(Work());
        _signals.End();
        var next = Work() with { WorkId = Guid.Parse("00000000-0000-4000-8000-0000000000c2"), Generation = 4 };
        _queue.Accept(next);
        _queue.RunSlice(Budget);
        Assert.True(WaitFor(() => _finished.Count == 1));
        Assert.Equal(next.WorkId, _finished.Single());
        Assert.All(Enumerable.Range(0, _channel.Count), i => Assert.Equal(next.WorkId.ToString(), _channel.Payload(i)["workId"]!.GetValue<string>()));
        Assert.Equal(3, _reader.Reads);
    }

    [Fact]
    public void Reconnect_mid_job_stops_the_old_job_and_sends_nothing_more()
    {
        _channel.AutoReply = false;
        _reader.Count = 650;
        Start(Work());
        _queue.RunSlice(Budget);
        Assert.True(WaitFor(() => _channel.Count == 1));
        _signals.End();
        var reads = _reader.Reads;
        _queue.RunSlice(Budget); // no current job
        _channel.ReplyTo(0);
        Thread.Sleep(50);
        Assert.Equal(reads, _reader.Reads);
        Assert.Equal(1, _channel.Count);
        Assert.Empty(_finished);
    }

    [Fact]
    public void Late_final_reply_of_the_old_job_after_reconnect_is_ignored()
    {
        _channel.AutoReply = false;
        _reader.Count = 3;
        Start(Work());
        _queue.RunSlice(Budget); // the old job sends its final chunk; the reply stays pending
        Assert.True(WaitFor(() => _channel.Count == 1));
        Assert.NotNull(_channel.Payload(0)["final"]);
        _signals.End();
        var next = Work() with { WorkId = Guid.Parse("00000000-0000-4000-8000-0000000000c2"), Generation = 4 };
        _queue.Accept(next);
        _channel.ReplyTo(0); // late completion of the old job, after the new job was accepted
        Thread.Sleep(50);
        Assert.Empty(_finished);
        _queue.RunSlice(Budget); // the new job is still current and runs
        Assert.True(WaitFor(() => _channel.Count == 2));
        Assert.Equal(next.WorkId.ToString(), _channel.Payload(1)["workId"]!.GetValue<string>());
        Assert.Equal(0L, _channel.Payload(1)["seq"]!.GetValue<long>());
        _channel.ReplyTo(1);
        Assert.True(WaitFor(() => _finished.Count == 1));
        Assert.Equal(next.WorkId, _finished.Single());
        Thread.Sleep(50);
        Assert.Single(_finished);
    }
}
