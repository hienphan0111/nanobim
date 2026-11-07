using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class FocusJobTests : IDisposable
{
    private const string Key = "DOC-KEY";
    private const string View = "VIEW-1";
    private static readonly Guid WorkId = Guid.Parse("00000000-0000-4000-8000-0000000000f1");

    private sealed class MemoryLog : IAdapterLog
    {
        public readonly ConcurrentQueue<string> Lines = new();
        public void Write(string level, string eventName, string? detail = null) => Lines.Enqueue(eventName + " " + detail);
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

    private sealed class FakeDocs : IFocusDocumentSource
    {
        public DocumentStatus? Status { get; set; } = new(5, true);
        public string? ActiveView { get; set; } = View;
        public DocumentStatus? GetStatus(string documentKey) => documentKey == Key ? Status : null;
        public int? GetHandle(string documentKey) => documentKey == Key && Status is not null ? 42 : null;
        public string? ActiveViewUniqueId(int handleId) => handleId == 42 ? ActiveView : null;
    }

    private sealed class FakeChannel : IAdapterRequestChannel
    {
        public readonly ConcurrentQueue<JsonObject> Sent = new();
        public event Action? HelloOk { add { } remove { } }

        public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
        {
            Assert.Equal("adapter.focusResult", method);
            var wire = FrameCodec.Encode(payload);
            Sent.Enqueue(JsonNode.Parse(wire.AsSpan(4))!.AsObject());
            return Task.FromResult(new JsonObject { ["ok"] = true, ["result"] = new JsonObject() });
        }
    }

    private sealed class FakeSignals : IAdapterLinkSignals
    {
        public event Action<string>? NotificationReceived { add { } remove { } }
        public event Action? PingTick { add { } remove { } }
        public event Action? SessionEnded;
        public void End() => SessionEnded?.Invoke();
    }

    private sealed class FakeFocuser : IViewFocuser
    {
        public int Calls;
        public int? Handle;
        public Func<FocusWorkItem, FocusOutcome>? Behavior;

        public FocusOutcome Focus(FocusWorkItem item, int handleId)
        {
            Calls++;
            Handle = handleId;
            return Behavior?.Invoke(item) ?? FocusOutcome.Success(View, new[] { "A", "B", "A" }, 0);
        }
    }

    private readonly FakeDocs _docs = new();
    private readonly FakeChannel _channel = new();
    private readonly FakeSignals _signals = new();
    private readonly FakeFocuser _focuser = new();
    private readonly MemoryLog _log = new();
    private readonly ConcurrentQueue<Guid> _finished = new();
    private readonly RevitWorkQueue _queue;

    public FocusJobTests()
    {
        _queue = new RevitWorkQueue(new FakeDispatcher(), _channel, new FakeReader(), _docs, TimeProvider.System, _log,
            (id, _) => _finished.Enqueue(id), _signals, null, null, _focuser, _docs);
    }

    public void Dispose()
    {
        foreach (var r in _channel.Sent) AssertValid(r);
    }

    private static FocusWorkItem Item(long epoch = 5, string view = View, Guid? id = null, long generation = 0, bool hasCamera = false) =>
        new(id ?? WorkId, Key, epoch, view, new[] { "A" }, hasCamera) { Generation = generation };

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

    private static readonly JsonSchema Schema = JsonSchema.FromFile(SchemaPath("addin-channel-focus-result.json"));

    private static void AssertValid(JsonObject payload)
    {
        var r = Schema.Evaluate(payload, new EvaluationOptions { OutputFormat = OutputFormat.List });
        Assert.True(r.IsValid, payload.ToJsonString());
    }

    private async Task<JsonObject> RunAsync(FocusWorkItem item)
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
        Assert.Empty(r["selectedUniqueIds"]!.AsArray());
        Assert.False(r.ContainsKey("actualViewUniqueId"));
    }

    private static string[] Warnings(JsonObject r) => r["warnings"]!.AsArray().Select(n => (string)n!).ToArray();

    [Fact]
    public async Task Happy_path_sends_one_applied_result()
    {
        _focuser.Behavior = _ => FocusOutcome.Success(View, new[] { "A", "B", "A" }, 0);
        var r = await RunAsync(Item());
        Assert.Equal("APPLIED", (string)r["status"]!);
        Assert.Equal(View, (string)r["actualViewUniqueId"]!);
        Assert.Equal(5, (long)r["epoch"]!);
        Assert.Equal(new[] { "A", "B" }, r["selectedUniqueIds"]!.AsArray().Select(n => (string)n!).ToArray());
        Assert.Equal(0, (int)r["missingElementCount"]!);
        Assert.Empty(Warnings(r));
        Assert.Equal(42, _focuser.Handle);
        await Until(() => _finished.Count == 1);
    }

    [Fact]
    public async Task Epoch_bump_inside_focus_is_stale()
    {
        _focuser.Behavior = _ => { _docs.Status = new DocumentStatus(6, true); return FocusOutcome.Success(View, Array.Empty<string>(), 0); };
        var r = await RunAsync(Item());
        AssertFailed(r, "STALE");
        Assert.Equal(6, (long)r["epoch"]!);
    }

    [Fact]
    public async Task Wrong_epoch_before_is_stale_and_the_focuser_is_not_called()
    {
        AssertFailed(await RunAsync(Item(epoch: 4)), "STALE");
        Assert.Equal(0, _focuser.Calls);
    }

    [Fact]
    public async Task Inactive_document_before_is_rejected()
    {
        _docs.Status = new DocumentStatus(5, false);
        AssertFailed(await RunAsync(Item()), "DOCUMENT_NOT_ACTIVE");
        Assert.Equal(0, _focuser.Calls);
    }

    [Fact]
    public async Task Closed_document_before_is_rejected()
    {
        _docs.Status = null;
        AssertFailed(await RunAsync(Item()), "DOCUMENT_CLOSED");
        Assert.Equal(0, _focuser.Calls);
    }

    [Fact]
    public async Task Inactive_document_after_is_rejected()
    {
        _focuser.Behavior = _ => { _docs.Status = new DocumentStatus(5, false); return FocusOutcome.Success(View, Array.Empty<string>(), 0); };
        AssertFailed(await RunAsync(Item()), "DOCUMENT_NOT_ACTIVE");
    }

    [Fact]
    public async Task Closed_document_after_is_rejected()
    {
        _focuser.Behavior = _ => { _docs.Status = null; return FocusOutcome.Success(View, Array.Empty<string>(), 0); };
        AssertFailed(await RunAsync(Item()), "DOCUMENT_CLOSED");
    }

    [Fact]
    public async Task A_different_active_view_after_focus_is_view_not_active_even_if_the_focuser_claims_success()
    {
        _focuser.Behavior = _ => { _docs.ActiveView = "OTHER"; return FocusOutcome.Success(View, new[] { "A" }, 0); };
        AssertFailed(await RunAsync(Item()), "VIEW_NOT_ACTIVE");
    }

    [Fact]
    public async Task No_active_view_after_focus_is_view_not_active()
    {
        _focuser.Behavior = _ => { _docs.ActiveView = null; return FocusOutcome.Success(View, new[] { "A" }, 0); };
        AssertFailed(await RunAsync(Item()), "VIEW_NOT_ACTIVE");
    }

    [Theory]
    [InlineData("TARGET_NOT_FOUND", "TARGET_NOT_FOUND")]
    [InlineData("VIEW_NOT_OPENABLE", "VIEW_NOT_OPENABLE")]
    [InlineData("LEAKY", "VIEW_NOT_OPENABLE")]
    public async Task A_focuser_failure_code_is_forwarded(string given, string expected)
    {
        _focuser.Behavior = _ => FocusOutcome.Failure(given);
        AssertFailed(await RunAsync(Item()), expected);
    }

    [Fact]
    public async Task A_throwing_focuser_gives_view_not_openable_and_the_queue_serves_the_next_item()
    {
        _focuser.Behavior = _ => throw new InvalidOperationException("LEAKY-VALUE");
        AssertFailed(await RunAsync(Item()), "VIEW_NOT_OPENABLE");
        Assert.Contains("focus.focuser_threw InvalidOperationException", _log.Lines);
        Assert.DoesNotContain(_log.Lines, l => l.Contains("LEAKY-VALUE"));
        await Until(() => _finished.Count == 1);

        _focuser.Behavior = null;
        _queue.Accept(Item(id: Guid.NewGuid()));
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _channel.Sent.Count == 2);
        Assert.Equal("APPLIED", (string)_channel.Sent.Last()["status"]!);
    }

    [Theory]
    [InlineData(false, 0, new string[0])]
    [InlineData(true, 0, new[] { "CAMERA_NOT_RESTORED" })]
    [InlineData(false, 2, new[] { "ELEMENTS_NOT_FOUND" })]
    [InlineData(true, 2, new[] { "CAMERA_NOT_RESTORED", "ELEMENTS_NOT_FOUND" })]
    public async Task Warnings_come_from_the_camera_flag_and_missing_elements(bool hasCamera, int missing, string[] expected)
    {
        _focuser.Behavior = _ => FocusOutcome.Success(View, new[] { "A" }, missing);
        var r = await RunAsync(Item(hasCamera: hasCamera));
        Assert.Equal("APPLIED", (string)r["status"]!);
        Assert.Equal(expected, Warnings(r));
        Assert.Equal(missing, (int)r["missingElementCount"]!);
    }

    [Theory]
    [InlineData("DOCUMENT_CLOSED")]
    [InlineData("DOCUMENT_NOT_ACTIVE")]
    [InlineData("STALE")]
    [InlineData("VIEW_NOT_ACTIVE")]
    public async Task Post_focus_failure_preserves_known_warnings_and_missing_count(string code)
    {
        _focuser.Behavior = _ =>
        {
            if (code == "DOCUMENT_CLOSED") _docs.Status = null;
            if (code == "DOCUMENT_NOT_ACTIVE") _docs.Status = new DocumentStatus(5, false);
            if (code == "STALE") _docs.Status = new DocumentStatus(6, true);
            if (code == "VIEW_NOT_ACTIVE") _docs.ActiveView = "OTHER";
            return FocusOutcome.Success(View, new[] { "A" }, 2);
        };
        var r = await RunAsync(Item(hasCamera: true));
        AssertFailed(r, code);
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED", "ELEMENTS_NOT_FOUND" }, Warnings(r));
        Assert.Equal(2, (int)r["missingElementCount"]!);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Camera_warning_is_preserved_without_a_successful_focuser_outcome(bool preflightFailure)
    {
        if (preflightFailure) _docs.Status = null;
        _focuser.Behavior = _ => FocusOutcome.Failure("TARGET_NOT_FOUND");
        var r = await RunAsync(Item(hasCamera: true));
        AssertFailed(r, preflightFailure ? "DOCUMENT_CLOSED" : "TARGET_NOT_FOUND");
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED" }, Warnings(r));
        Assert.Equal(0, (int)r["missingElementCount"]!);
    }

    [Theory]
    [InlineData("DOCUMENT_CLOSED", 5)]
    [InlineData("DOCUMENT_NOT_ACTIVE", 5)]
    [InlineData("STALE", 6)]
    public async Task A_throwing_focuser_still_rechecks_document_and_epoch(string code, long epoch)
    {
        _focuser.Behavior = _ =>
        {
            _docs.Status = code == "DOCUMENT_CLOSED" ? null : new DocumentStatus(epoch, code != "DOCUMENT_NOT_ACTIVE");
            throw new InvalidOperationException("LEAKY-VALUE");
        };
        var r = await RunAsync(Item(hasCamera: true));
        AssertFailed(r, code);
        Assert.Equal(epoch, (long)r["epoch"]!);
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED" }, Warnings(r));
        Assert.Contains("focus.focuser_threw InvalidOperationException", _log.Lines);
        Assert.DoesNotContain(_log.Lines, l => l.Contains("LEAKY-VALUE"));
    }

    [Fact]
    public async Task Selection_is_deduped_in_order_and_capped()
    {
        var ids = Enumerable.Range(0, 1500).Select(i => "E" + (i % 1200)).ToList();
        _focuser.Behavior = _ => FocusOutcome.Success(View, ids, 0);
        var r = await RunAsync(Item());
        var sent = r["selectedUniqueIds"]!.AsArray().Select(n => (string)n!).ToList();
        Assert.Equal(1000, sent.Count);
        Assert.Equal(ids.Distinct().Take(1000), sent);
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
    public async Task Session_loss_during_focus_sends_nothing()
    {
        _focuser.Behavior = _ => { _signals.End(); return FocusOutcome.Success(View, Array.Empty<string>(), 0); };
        _queue.Accept(Item());
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Task.Delay(100);
        Assert.Empty(_channel.Sent);
        Assert.Empty(_finished);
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
    public async Task A_newer_generation_item_replaces_a_stuck_older_job_which_then_sends_nothing()
    {
        _queue.Accept(Item(generation: 0));
        _queue.Accept(Item(id: Guid.NewGuid(), generation: 1));
        _queue.RunSlice(RevitWorkQueue.DefaultBudget);
        await Until(() => _channel.Sent.Count == 1);
        await Task.Delay(50);
        Assert.Single(_channel.Sent);
    }
}
