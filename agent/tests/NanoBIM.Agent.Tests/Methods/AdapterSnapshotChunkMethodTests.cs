using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Work;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class AdapterSnapshotChunkMethodTests
{
    private sealed class FakeClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 11, 5, 10, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static readonly Guid SessionA = new(1, 0, 0, new byte[8]);
    private static readonly Guid SessionB = new(2, 0, 0, new byte[8]);

    private static AdapterSession S(Guid id) =>
        new(id, 100, 2025, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch);

    private sealed class Fixture
    {
        public readonly FakeClock Clock = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly SnapshotStore Store;
        public readonly MethodRegistry Methods = new();
        public readonly List<Guid> Created = new();

        public Fixture()
        {
            Store = new SnapshotStore(Clock);
            Sessions.TryAdd("A", S(SessionA));
            Sessions.TryAdd("B", S(SessionB));
            Queue.OnWorkFailed += Store.OnWorkFailed;
            AdapterSnapshotChunkMethod.Register(Methods, Sessions, Queue, Store);
        }

        public Guid Start(string conn, Guid session, long epoch = 5)
        {
            var item = AdapterWorkQueueTests.Item();
            Assert.True(Queue.TryEnqueue(conn, item));
            Queue.TryTake(conn);
            var snap = Guid.NewGuid();
            Created.Add(snap);
            Store.Create(snap, Guid.NewGuid(), "ACTIVE_VIEW", new string('a', 64), epoch, item.WorkId, session);
            return item.WorkId;
        }

        public async Task<JsonNode?> Call(string conn, JsonNode? payload)
        {
            Assert.True(Methods.TryGet(AdapterSnapshotChunkMethod.Name, out var r));
            return await r.Handler(payload, new ConnectionContext(conn), CancellationToken.None);
        }

        public async Task AssertInvalid(string conn, JsonNode? payload) =>
            await Assert.ThrowsAsync<InvalidPayloadException>(() => Call(conn, payload));
    }

    internal static JsonObject El(string id = "u", string doc = "d", string? value = null) => new()
    {
        ["uniqueId"] = id,
        ["documentKey"] = doc,
        ["linkInstancePath"] = new JsonArray(),
        ["parameters"] = new JsonArray(new JsonObject { ["parameterIdentity"] = "builtin:WIDTH", ["value"] = value is null ? JsonValue.Create(1) : JsonValue.Create(value), ["unit"] = "mm" }),
    };

    internal static JsonObject Chunk(Guid workId, long seq, int elements = 1, JsonNode? final = null)
    {
        var arr = new JsonArray();
        for (var i = 0; i < elements; i++) arr.Add(El());
        return new JsonObject { ["workId"] = workId.ToString("D"), ["seq"] = seq, ["elements"] = arr, ["final"] = final };
    }

    internal static JsonObject Final(string state = "COMPLETE", long epochEnd = 5, int read = 1) => new()
    {
        ["state"] = state,
        ["epochEnd"] = epochEnd,
        ["coverage"] = new JsonObject { ["expected"] = read, ["read"] = read, ["unsupported"] = 0, ["failed"] = 0 },
    };

    private static SnapshotView Single(Fixture f, Guid snapshotId)
    {
        Assert.True(f.Store.TryGet(snapshotId, out var v));
        return v;
    }

    private static (Fixture F, Guid Work, Guid Snap) Started()
    {
        var f = new Fixture();
        var item = AdapterWorkQueueTests.Item();
        f.Queue.TryEnqueue("A", item);
        f.Queue.TryTake("A");
        var snap = Guid.NewGuid();
        f.Store.Create(snap, Guid.NewGuid(), "ACTIVE_VIEW", new string('a', 64), 5, item.WorkId, SessionA);
        return (f, item.WorkId, snap);
    }

    [Fact]
    public async Task Consecutive_chunks_are_accepted_and_final_completes_and_frees_queue()
    {
        var (f, w, s) = Started();
        var r = await f.Call("A", Chunk(w, 0, 2));
        Assert.True(r!["continue"]!.GetValue<bool>());
        r = await f.Call("A", Chunk(w, 1, 1, Final(read: 3)));
        Assert.True(r!["continue"]!.GetValue<bool>());
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Complete, v.State);
        Assert.Equal(3, v.Elements.Count);
        Assert.Equal(2, v.NextSeq);
        Assert.Equal(new SnapshotCoverage(3, 3, 0, 0), v.Coverage);
        Assert.NotNull(v.FinishedAt);
        Assert.True(f.Queue.TryEnqueue("A", AdapterWorkQueueTests.Item())); // queue item completed
    }

    [Fact]
    public async Task Unknown_work_id_is_invalid_and_changes_nothing()
    {
        var (f, w, s) = Started();
        await f.AssertInvalid("A", Chunk(Guid.NewGuid(), 0));
        Assert.Equal(SnapshotState.Reading, Single(f, s).State);
        Assert.Equal(0, Single(f, s).NextSeq);
    }

    [Fact]
    public async Task Other_sessions_work_id_is_invalid_and_leaves_that_snapshot_untouched()
    {
        var (f, w, s) = Started();
        await f.AssertInvalid("B", Chunk(w, 0));
        await f.AssertInvalid("B", Chunk(w, 7)); // would be a gap for the owner
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Reading, v.State);
        Assert.Equal(0, v.NextSeq);
        Assert.Empty(v.Elements);
        Assert.True((await f.Call("A", Chunk(w, 0)))!["continue"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Unknown_connection_is_invalid()
    {
        var (f, w, _) = Started();
        await f.AssertInvalid("nope", Chunk(w, 0));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(5)]
    public async Task Seq_gap_fails_snapshot(long badSeq)
    {
        var (f, w, s) = Started();
        await f.AssertInvalid("A", Chunk(w, badSeq));
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Failed, v.State);
        Assert.Equal(v.EpochStart, v.EpochEnd);
        Assert.True(f.Queue.TryEnqueue("A", AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Seq_replay_fails_snapshot()
    {
        var (f, w, s) = Started();
        await f.Call("A", Chunk(w, 0));
        await f.AssertInvalid("A", Chunk(w, 0));
        Assert.Equal(SnapshotState.Failed, Single(f, s).State);
    }

    [Fact]
    public async Task More_than_10000_elements_fails_snapshot()
    {
        var (f, w, s) = Started();
        for (var i = 0; i < 50; i++) await f.Call("A", Chunk(w, i, 200));
        Assert.Equal(10000, Single(f, s).Elements.Count);
        await f.AssertInvalid("A", Chunk(w, 50, 1));
        Assert.Equal(SnapshotState.Failed, Single(f, s).State);
    }

    [Fact]
    public async Task More_than_32_MiB_fails_snapshot()
    {
        var (f, w, s) = Started();
        var big = new string('x', 1_000_000);
        long seq = 0;
        for (var i = 0; i < 40; i++)
        {
            var c = new JsonObject { ["workId"] = w.ToString("D"), ["seq"] = seq, ["elements"] = new JsonArray(El(big)), ["final"] = null };
            {
                try { await f.Call("A", c); seq++; }
                catch (InvalidPayloadException) { break; }
            }
        }
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Failed, v.State);
        Assert.True(v.TotalBytes <= SnapshotStore.MaxBytes);
    }

    [Fact]
    public async Task Chunk_after_final_is_rejected_and_final_state_is_kept()
    {
        var (f, w, s) = Started();
        await f.Call("A", Chunk(w, 0, 1, Final("PARTIAL")));
        await f.AssertInvalid("A", Chunk(w, 1));
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Partial, v.State);
        Assert.Single(v.Elements);
    }

    [Fact]
    public async Task Complete_with_changed_epoch_is_invalid_and_fails_never_stale()
    {
        var (f, w, s) = Started();
        await f.AssertInvalid("A", Chunk(w, 0, 1, Final("COMPLETE", 6)));
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Failed, v.State);
        Assert.Equal(5, v.EpochEnd);
    }

    [Theory]
    [InlineData(2, 1, 0, 0)]
    [InlineData(1, 1, 1, 0)]
    [InlineData(1, 1, 0, 1)]
    [InlineData(2, 2, 0, 0)]
    public async Task Complete_requires_full_coverage_of_the_stored_elements(int expected, int read, int unsupported, int failed)
    {
        var (f, w, s) = Started();
        var final = Final();
        final["coverage"] = new JsonObject { ["expected"] = expected, ["read"] = read, ["unsupported"] = unsupported, ["failed"] = failed };
        await f.AssertInvalid("A", Chunk(w, 0, 1, final));
        var view = Single(f, s);
        Assert.Equal(SnapshotState.Failed, view.State);
        Assert.Equal(view.EpochStart, view.EpochEnd);
        Assert.NotNull(view.FinishedAt);
        Assert.Empty(view.Elements);
        Assert.True(f.Queue.TryEnqueue("A", AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Stored_elements_are_isolated_from_payload_and_view_mutations()
    {
        var (f, w, s) = Started();
        var chunk = Chunk(w, 0, 1, Final());
        await f.Call("A", chunk);
        var before = Single(f, s);
        chunk["elements"]![0]!["uniqueId"] = "changed input";
        before.Elements[0].Element["parameters"]![0]!["value"] = "changed view";

        var after = Single(f, s);
        Assert.Equal("u", after.Elements[0].Element["uniqueId"]!.GetValue<string>());
        Assert.Equal(1, after.Elements[0].Element["parameters"]![0]!["value"]!.GetValue<int>());
        Assert.Equal(after.Elements[0].ByteSize, SnapshotStore.MeasureBytes(after.Elements[0].Element));
        Assert.Equal(before.TotalBytes, after.TotalBytes);
        Assert.Equal(SnapshotState.Complete, after.State);
    }

    [Theory]
    [InlineData("builtin:WIDTH\\n")]
    [InlineData("builtin:WIDTH\\uD800")]
    public async Task Malformed_wire_identity_fails_owned_work(string encodedIdentity)
    {
        var (f, w, s) = Started();
        var json = Chunk(w, 0).ToJsonString().Replace("builtin:WIDTH", encodedIdentity, StringComparison.Ordinal);
        await f.AssertInvalid("A", JsonNode.Parse(json));
        Assert.Equal(SnapshotState.Failed, Single(f, s).State);
        Assert.True(f.Queue.TryEnqueue("A", AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Stale_final_keeps_given_epoch_end()
    {
        var (f, w, s) = Started();
        await f.Call("A", Chunk(w, 0, 1, Final("STALE", 9)));
        var v = Single(f, s);
        Assert.Equal(SnapshotState.Stale, v.State);
        Assert.Equal(9, v.EpochEnd);
    }

    public static IEnumerable<object[]> Malformed()
    {
        yield return new object[] { "extra member", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["extra"] = 1; return o; }) };
        yield return new object[] { "201 elements", (Func<Guid, JsonObject>)(w => Chunk(w, 0, 201)) };
        yield return new object[] { "bad final state", (Func<Guid, JsonObject>)(w => Chunk(w, 0, 1, Final("READING"))) };
        yield return new object[] { "negative seq", (Func<Guid, JsonObject>)(w => Chunk(w, -1)) };
        yield return new object[] { "fractional seq", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["seq"] = 0.5; return o; }) };
        yield return new object[] { "missing final", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o.Remove("final"); return o; }) };
        yield return new object[] { "element extra", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["elements"]![0]!["x"] = 1; return o; }) };
        yield return new object[] { "bad identity", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["elements"]![0]!["parameters"]![0]!["parameterIdentity"] = "bad"; return o; }) };
        yield return new object[] { "object value", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["elements"]![0]!["parameters"]![0]!["value"] = new JsonObject(); return o; }) };
        yield return new object[] { "final extra", (Func<Guid, JsonObject>)(w => { var f = Final(); f["x"] = 1; return Chunk(w, 0, 1, f); }) };
        yield return new object[] { "coverage missing", (Func<Guid, JsonObject>)(w => { var f = Final(); f["coverage"]!.AsObject().Remove("failed"); return Chunk(w, 0, 1, f); }) };
        yield return new object[] { "bad work id", (Func<Guid, JsonObject>)(w => { var o = Chunk(w, 0); o["workId"] = "nope"; return o; }) };
    }

    [Theory]
    [MemberData(nameof(Malformed))]
    public async Task Malformed_payload_is_invalid(string scenario, Func<Guid, JsonObject> make)
    {
        var (f, w, s) = Started();
        await f.AssertInvalid("A", make(w));
        Assert.Equal(scenario == "bad work id" ? SnapshotState.Reading : SnapshotState.Failed, Single(f, s).State);
        Assert.Empty(Single(f, s).Elements);
    }

    [Fact]
    public async Task Non_object_payload_is_invalid()
    {
        var (f, _, _) = Started();
        await f.AssertInvalid("A", new JsonArray());
        await f.AssertInvalid("A", null);
    }

    [Fact]
    public async Task Fifth_snapshot_evicts_oldest_whose_running_work_gets_continue_false_once()
    {
        var f = new Fixture();
        var first = f.Start("A", SessionA);
        f.Queue.TryTake("A");
        for (var i = 0; i < 4; i++) f.Store.Create(Guid.NewGuid(), Guid.NewGuid(), "c", new string('a', 64), 1, Guid.NewGuid(), SessionB);
        Assert.Equal(4, f.Store.Count);
        var r = await f.Call("A", Chunk(first, 0));
        Assert.False(r!["continue"]!.GetValue<bool>());
        Assert.True(f.Queue.TryEnqueue("A", AdapterWorkQueueTests.Item())); // work item completed
        await f.AssertInvalid("A", Chunk(first, 1)); // forgotten
    }

    [Fact]
    public void Finished_snapshot_is_found_at_14_59_and_gone_at_15_01()
    {
        var f = new Fixture();
        var id = Guid.NewGuid();
        var work = Guid.NewGuid();
        f.Store.Create(id, Guid.NewGuid(), "c", new string('a', 64), 1, work, SessionA);
        f.Store.OnWorkFailed(work);
        f.Clock.Now += TimeSpan.FromSeconds(14 * 60 + 59);
        Assert.True(f.Store.TryGet(id, out _));
        f.Clock.Now += TimeSpan.FromSeconds(2);
        Assert.False(f.Store.TryGet(id, out _));
    }

    [Fact]
    public void Expired_snapshots_are_removed_on_create_and_reading_ones_do_not_expire()
    {
        var f = new Fixture();
        for (var i = 0; i < 3; i++)
        {
            var w = Guid.NewGuid();
            f.Store.Create(Guid.NewGuid(), Guid.NewGuid(), "c", new string('a', 64), 1, w, SessionA);
            if (i < 2) f.Store.OnWorkFailed(w);
        }
        f.Clock.Now += TimeSpan.FromMinutes(16);
        var evictedProbe = Guid.NewGuid();
        f.Store.Create(Guid.NewGuid(), Guid.NewGuid(), "c", new string('a', 64), 1, evictedProbe, SessionA);
        Assert.Equal(2, f.Store.Count); // the two failed ones expired, the reading one stays
    }

    [Fact]
    public void Disconnect_mid_read_fails_snapshot()
    {
        var f = new Fixture();
        f.Start("A", SessionA);
        f.Start("B", SessionB); // only the disconnected session's snapshot fails
        Assert.True(f.Queue.FailConnection("A"));
        Assert.Equal(SnapshotState.Failed, Single(f, f.Created[0]).State);
        Assert.Equal(SnapshotState.Reading, Single(f, f.Created[1]).State);
    }

    [Fact]
    public async Task Log_never_contains_element_values_ids_document_keys_or_field_names()
    {
        const string Uid = "SENTINEL-UNIQUE-ID", Doc = "SENTINEL-DOCUMENT-KEY", Val = "SENTINEL-VALUE";
        var (f, w, s) = Started();
        var frames = new List<JsonObject>
        {
            Req(1, "channel.hello", new JsonObject()),
            Req(2, AdapterSnapshotChunkMethod.Name, Chunk2(w, 0, Uid, Doc, Val, null)),
            Req(3, AdapterSnapshotChunkMethod.Name, Chunk2(w, 5, Uid, Doc, Val, null)), // gap -> INVALID_REQUEST
            Req(4, AdapterSnapshotChunkMethod.Name, Chunk2(w, 6, Uid, Doc, Val, null)),
        };
        var input = new MemoryStream(frames.SelectMany(fr => FrameCodec.Encode(fr)).ToArray());
        var log = new StringWriter();
        var conn = new ChannelConnection(new AcceptHello(), f.Methods, new JsonLineChannelLog(log));
        await conn.RunAsync(new SinkStream(input, 4), new ConnectionContext("A"), CancellationToken.None);
        var text = log.ToString();
        Assert.True(text.Contains("INVALID_REQUEST"), text);
        foreach (var secret in new[] { Uid, Doc, Val, "uniqueId", "documentKey", "parameterIdentity", "WIDTH" })
            Assert.DoesNotContain(secret, text);
        Assert.Equal(SnapshotState.Failed, Single(f, s).State);
    }

    private static JsonObject Req(long id, string method, JsonNode? payload) =>
        new() { ["requestId"] = id, ["method"] = method, ["payload"] = payload };

    private static JsonObject Chunk2(Guid w, long seq, string uid, string doc, string val, JsonNode? final) => new()
    {
        ["workId"] = w.ToString("D"),
        ["seq"] = seq,
        ["elements"] = new JsonArray(El(uid, doc, val)),
        ["final"] = final,
    };

    private sealed class AcceptHello : IHelloHandler
    {
        public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct) =>
            new(HelloOutcome.Accept(new JsonObject()));
    }

    private sealed class SinkStream : Stream
    {
        private readonly Stream _in;
        public SinkStream(Stream input) => _in = input;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        private readonly TaskCompletionSource _done = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly MemoryStream _out = new();
        private readonly int _expectedFrames;
        public SinkStream(Stream input, int expectedFrames) : this(input) => _expectedFrames = expectedFrames;
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            var n = await _in.ReadAsync(buffer, ct);
            if (n > 0) return n;
            await _done.Task.WaitAsync(TimeSpan.FromSeconds(10), ct); // keep the connection open until every reply is written
            return 0;
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            lock (_out)
            {
                _out.Write(buffer.Span);
                var bytes = _out.GetBuffer();
                int pos = 0, frames = 0;
                while (pos + 4 <= _out.Length && pos + 4 + (int)BitConverter.ToUInt32(bytes, pos) <= _out.Length)
                {
                    pos += 4 + (int)BitConverter.ToUInt32(bytes, pos);
                    frames++;
                }
                if (frames >= _expectedFrames) _done.TrySetResult();
            }
            return ValueTask.CompletedTask;
        }
    }
}
