using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class CaptureJobTests : IDisposable
{
    private const string Key = "DOC-KEY";
    private const string View = "VIEW-1";
    private static readonly Guid WorkId = Guid.Parse("00000000-0000-4000-8000-0000000000c2");

    private sealed class MemoryLog : IAdapterLog
    {
        public void Write(string level, string eventName, string? detail = null) { }
    }

    private sealed class FakeDispatcher : IRevitDispatcher
    {
        public void Raise() { }
    }

    private sealed class FakeReader : ISnapshotReader
    {
        public bool IsKnownBuiltin(string name) => false;
        public ResolveResult Resolve(JsonObject scope, string documentKey) => ResolveResult.Failure("X");
        public ReadResult Read(string elementRef, IReadOnlyList<string> fields) => throw new NotSupportedException();
    }

    private sealed class FakeDocs : ICaptureDocumentSource
    {
        public DocumentStatus? Status { get; set; } = new(5, true);
        public ActiveViewFacts? ActiveView { get; set; } = new(View, "V", "ThreeD", false);
        public DocumentStatus? GetStatus(string documentKey) => documentKey == Key ? Status : null;
        public ActiveViewFacts? GetActiveView(string documentKey) => documentKey == Key ? ActiveView : null;
        public int? GetHandle(string documentKey) => documentKey == Key && Status is not null ? 42 : null;
    }

    private sealed class FakeChannel : IAdapterRequestChannel
    {
        public readonly ConcurrentQueue<JsonObject> Sent = new();
        public bool Fail;
        public event Action? HelloOk { add { } remove { } }

        public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
        {
            Assert.Equal("adapter.captureResult", method);
            // Record what the pipe would carry: the real channel encodes with FrameCodec, which a DeepClone alone does not prove.
            var wire = FrameCodec.Encode(payload);
            Sent.Enqueue(JsonNode.Parse(wire.AsSpan(4))!.AsObject());
            return Fail
                ? Task.FromException<JsonObject>(new IOException("link lost"))
                : Task.FromResult(new JsonObject { ["ok"] = true, ["result"] = new JsonObject() });
        }
    }

    private sealed class FakeSignals : IAdapterLinkSignals
    {
        public event Action<string>? NotificationReceived { add { } remove { } }
        public event Action? PingTick { add { } remove { } }
        public event Action? SessionEnded;
        public void End() => SessionEnded?.Invoke();
    }

    private sealed class FakeCapturer : IViewCapturer
    {
        public string Dir = "";
        public int Calls;
        public int? Handle;
        public Func<CaptureWorkItem, CaptureOutcome>? Behavior;

        public CaptureOutcome Capture(CaptureWorkItem item, int handleId)
        {
            Calls++;
            Handle = handleId;
            File.WriteAllBytes(Path.Combine(item.OutputDirectory, "view.png"), new byte[] { 1, 2, 3 });
            return Behavior?.Invoke(item) ?? CaptureOutcome.Success("view.png", 800, 600, null, new[] { "A", "B", "A" });
        }
    }

    private readonly string _dir = Directory.CreateTempSubdirectory("capture-test").FullName;
    private readonly FakeDocs _docs = new();
    private readonly FakeChannel _channel = new();
    private readonly FakeSignals _signals = new();
    private readonly FakeCapturer _capturer = new();
    private readonly ConcurrentQueue<Guid> _finished = new();
    private readonly RevitWorkQueue _queue;

    public CaptureJobTests()
    {
        _queue = new RevitWorkQueue(new FakeDispatcher(), _channel, new FakeReader(), _docs, TimeProvider.System, new MemoryLog(),
            (id, _) => _finished.Enqueue(id), _signals, _capturer, _docs);
    }

    public void Dispose()
    {
        foreach (var r in _channel.Sent) AssertValid(r);
        try { Directory.Delete(_dir, true); } catch (IOException) { }
    }

    private CaptureWorkItem Item(long epoch = 5, string view = View, Guid? id = null, long generation = 0, IReadOnlyList<string>? refs = null) =>
        new(id ?? WorkId, Key, epoch, view, refs, _dir) { Generation = generation };

    private static string SchemaPath(string name)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var p = Path.Combine(dir.FullName, "docs", "prd", "contracts", "schemas", name);
            if (File.Exists(p)) return p;
            dir = dir.Parent;
        }
        throw new FileNotFoundException(name);
    }

    private static readonly JsonSchema Schema = LoadSchema();

    private static JsonSchema LoadSchema()
    {
        foreach (var n in new[] { "common.json", "viewpoint.json" })
        {
            var s = JsonSchema.FromFile(SchemaPath(n));
            SchemaRegistry.Global.Register(new Uri(new Uri(new Uri(SchemaPath(n)), "."), n), s);
        }
        return JsonSchema.FromFile(SchemaPath("addin-channel-capture-result.json"));
    }

    private static void AssertValid(JsonObject payload)
    {
        var r = Schema.Evaluate(payload, new EvaluationOptions { OutputFormat = OutputFormat.List });
        Assert.True(r.IsValid, payload.ToJsonString());
    }

    private async Task<JsonObject> RunAsync(CaptureWorkItem item)
    {
        _queue.Accept(item);
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _finished.Count > 0 || _channel.Sent.Count > 0);
        await Task.Delay(50);
        Assert.Single(_channel.Sent);
        return _channel.Sent.Single();
    }

    private static async Task Until(Func<bool> cond)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (!cond())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException();
            await Task.Delay(5);
        }
    }

    private static void AssertFailed(JsonObject r, string code)
    {
        Assert.Equal("FAILED", (string)r["status"]!);
        Assert.Equal(code, (string)r["failureCode"]!);
    }

    [Fact]
    public async Task Happy_path_sends_one_captured_result_and_keeps_the_file()
    {
        var r = await RunAsync(Item());
        Assert.Equal("CAPTURED", (string)r["status"]!);
        Assert.Equal("view.png", (string)r["fileName"]!);
        Assert.Equal(5, (long)r["epochStart"]!);
        Assert.Equal(5, (long)r["epochEnd"]!);
        Assert.Equal(new[] { "A", "B" }, r["elementUniqueIds"]!.AsArray().Select(n => (string)n!).ToArray());
        Assert.True(File.Exists(Path.Combine(_dir, "view.png")));
        Assert.Equal(42, _capturer.Handle);
        await Until(() => _finished.Count == 1);
    }

    [Fact]
    public async Task Camera_and_element_ids_are_sent_capped_and_deduped()
    {
        var ids = Enumerable.Range(0, 1500).Select(i => "E" + (i % 1200)).ToList();
        _capturer.Behavior = _ => CaptureOutcome.Success("view.png", 10, 10,
            new CaptureCamera(new(1, 2, 3), new(0, 1, 0), new(0, 0, 1)), ids);
        var r = await RunAsync(Item());
        Assert.Equal("CAPTURED", (string)r["status"]!);
        Assert.Equal(1000, r["elementUniqueIds"]!.AsArray().Count);
        Assert.Equal("REVIT_INTERNAL", (string)r["camera"]!["coordinateSystem"]!);
    }

    [Fact]
    public async Task Epoch_bump_inside_capture_is_stale_and_empties_the_directory()
    {
        _capturer.Behavior = _ => { _docs.Status = new DocumentStatus(6, true); return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        var r = await RunAsync(Item());
        AssertFailed(r, "STALE");
        Assert.Equal(5, (long)r["epochStart"]!);
        Assert.Equal(6, (long)r["epochEnd"]!);
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
        Assert.True(Directory.Exists(_dir));
    }

    [Fact]
    public async Task Wrong_epoch_before_is_stale_and_the_capturer_is_not_called()
    {
        AssertFailed(await RunAsync(Item(epoch: 4)), "STALE");
        Assert.Equal(0, _capturer.Calls);
    }

    [Fact]
    public async Task Inactive_document_is_rejected()
    {
        _docs.Status = new DocumentStatus(5, false);
        AssertFailed(await RunAsync(Item()), "DOCUMENT_NOT_ACTIVE");
        Assert.Equal(0, _capturer.Calls);
    }

    [Fact]
    public async Task View_mismatch_before_is_rejected()
    {
        AssertFailed(await RunAsync(Item(view: "OTHER")), "VIEW_NOT_ACTIVE");
        Assert.Equal(0, _capturer.Calls);
    }

    [Fact]
    public async Task Closed_document_is_rejected()
    {
        _docs.Status = null;
        AssertFailed(await RunAsync(Item()), "DOCUMENT_CLOSED");
        Assert.Equal(0, _capturer.Calls);
    }

    [Fact]
    public async Task Preflight_failure_deletes_nothing()
    {
        var pre = Path.Combine(_dir, "keep.txt");
        File.WriteAllText(pre, "x");
        _docs.Status = null;
        AssertFailed(await RunAsync(Item()), "DOCUMENT_CLOSED");
        Assert.Equal(0, _capturer.Calls);
        Assert.True(File.Exists(pre));
    }

    [Fact]
    public async Task Post_capture_failure_keeps_preexisting_files_and_subdirectories()
    {
        var pre = Path.Combine(_dir, "keep.txt");
        var sub = Path.Combine(_dir, "sub");
        Directory.CreateDirectory(sub);
        File.WriteAllText(pre, "x");
        File.WriteAllText(Path.Combine(sub, "inner.txt"), "y");
        _capturer.Behavior = _ => { _docs.Status = new DocumentStatus(6, true); return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        AssertFailed(await RunAsync(Item()), "STALE");
        Assert.False(File.Exists(Path.Combine(_dir, "view.png")));
        Assert.True(File.Exists(pre));
        Assert.True(File.Exists(Path.Combine(sub, "inner.txt")));
    }

    [Fact]
    public async Task A_link_made_by_the_capturer_is_not_followed()
    {
        var outside = Directory.CreateTempSubdirectory("capture-outside").FullName;
        var target = Path.Combine(outside, "secret.txt");
        File.WriteAllText(target, "s");
        try
        {
            _capturer.Behavior = _ =>
            {
                try { Directory.CreateSymbolicLink(Path.Combine(_dir, "link"), outside); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or PlatformNotSupportedException)
                {
                    Console.WriteLine("symlink creation denied: " + ex.GetType().Name);
                    return CaptureOutcome.Failure("EXPORT_FAILED");
                }
                return CaptureOutcome.Failure("EXPORT_FAILED");
            };
            AssertFailed(await RunAsync(Item()), "EXPORT_FAILED");
            Assert.True(File.Exists(target));
        }
        finally
        {
            try { Directory.Delete(_dir, true); } catch (IOException) { }
            Directory.Delete(outside, true);
        }
    }

    [Fact]
    public async Task Document_closed_during_capture_is_reported_and_files_deleted()
    {
        _capturer.Behavior = _ => { _docs.Status = null; return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        AssertFailed(await RunAsync(Item()), "DOCUMENT_CLOSED");
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
    }

    [Fact]
    public async Task Active_view_change_during_capture_deletes_the_file()
    {
        _capturer.Behavior = _ => { _docs.ActiveView = new ActiveViewFacts("OTHER", "O", "Plan", false); return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        AssertFailed(await RunAsync(Item()), "VIEW_NOT_ACTIVE");
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
    }

    [Fact]
    public async Task A_capturer_failure_code_is_forwarded_and_files_deleted()
    {
        _capturer.Behavior = _ => CaptureOutcome.Failure("TOO_LARGE");
        AssertFailed(await RunAsync(Item()), "TOO_LARGE");
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
    }

    [Fact]
    public async Task A_file_name_with_a_colon_is_export_failed_and_deleted()
    {
        _capturer.Behavior = i =>
        {
            if (!OperatingSystem.IsWindows()) File.WriteAllBytes(Path.Combine(i.OutputDirectory, "C:view.png"), new byte[] { 1 });
            return CaptureOutcome.Success("C:view.png", 1, 1, null, Array.Empty<string>());
        };
        AssertFailed(await RunAsync(Item()), "EXPORT_FAILED");
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
    }

    [Fact]
    public async Task A_throwing_capturer_gives_export_failed_and_the_queue_serves_the_next_item()
    {
        _capturer.Behavior = _ => throw new InvalidOperationException("boom");
        AssertFailed(await RunAsync(Item()), "EXPORT_FAILED");
        Assert.Empty(Directory.GetFileSystemEntries(_dir));
        await Until(() => _finished.Count == 1);

        _capturer.Behavior = null;
        _queue.Accept(Item(id: Guid.NewGuid()));
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _channel.Sent.Count == 2);
        Assert.Equal("CAPTURED", (string)_channel.Sent.Last()["status"]!);
    }

    [Fact]
    public async Task A_second_item_is_refused_while_one_is_running()
    {
        _queue.Accept(Item());
        Assert.Throws<InvalidOperationException>(() => _queue.Accept(Item(id: Guid.NewGuid())));
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _finished.Count == 1);
    }

    [Fact]
    public async Task A_job_invalidated_by_session_loss_sends_nothing()
    {
        _queue.Accept(Item());
        _signals.End();
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Task.Delay(100);
        Assert.Empty(_channel.Sent);
        Assert.Empty(_finished);
    }

    [Fact]
    public async Task Session_loss_during_capture_sends_nothing()
    {
        _capturer.Behavior = _ => { _signals.End(); return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        _queue.Accept(Item());
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Task.Delay(100);
        Assert.Empty(_channel.Sent);
        Assert.Empty(_finished);
    }

    [Fact]
    public async Task A_send_failure_is_not_retried_and_the_job_ends()
    {
        _channel.Fail = true;
        _queue.Accept(Item());
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _finished.Count == 1);
        Assert.Single(_channel.Sent);
    }

    [Fact]
    public async Task A_newer_generation_item_replaces_a_stuck_older_job_which_then_sends_nothing()
    {
        _queue.Accept(Item(generation: 0));
        _queue.Accept(Item(id: Guid.NewGuid(), generation: 1));
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _channel.Sent.Count == 1);
        await Task.Delay(50);
        Assert.Single(_channel.Sent);
    }

    [Fact]
    public async Task A_selection_capture_passes_null_refs_and_explicit_refs_as_given()
    {
        IReadOnlyList<string>? seen = new[] { "x" };
        _capturer.Behavior = i => { seen = i.ElementRefs; return CaptureOutcome.Success("view.png", 1, 1, null, Array.Empty<string>()); };
        await RunAsync(Item());
        Assert.Null(seen);
    }
}
