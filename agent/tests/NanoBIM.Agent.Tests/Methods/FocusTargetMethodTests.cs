using System.Text.Json.Nodes;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Captures;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public sealed class FocusTargetMethodTests
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid SessionId = Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid OldSession = Guid.Parse("77777777-7777-4777-8777-777777777777");
    private static readonly Guid BindingActive = Guid.Parse("33333333-3333-4333-8333-333333333333");
    private static readonly Guid BindingOther = Guid.Parse("44444444-4444-4444-8444-444444444444");
    private const string Conn = "conn-1", ActiveKey = "doc-active", OtherKey = "doc-other", Build = "20250101_1515(x64)", View = "view-1";
    private const string Key = "66666666-6666-4666-8666-666666666666";
    private const long ActiveEpoch = 5;

    private sealed class Env
    {
        public readonly DeviceCredentialStore Credentials = new();
        public readonly LocalHandshakeStore Handshakes = new();
        public readonly ProjectBindingStore Bindings = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly AdapterNotifier Notifier = new();
        public readonly WorkWaiters Waiters = new();
        public readonly MethodRegistry Registry = new();
        public readonly FocusResultCache Cache = new();

        public Env(bool handshake, bool enroll, bool activeDoc, TimeSpan? deadline)
        {
            if (handshake) Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) Credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            Bindings.Replace(Project, new[] { new ProjectBinding(BindingActive, "CLOUD", ActiveKey), new ProjectBinding(BindingOther, "CLOUD", OtherKey) });
            Sessions.TryAdd(Conn, new AdapterSession(SessionId, 1, 2025, Build, new string('c', 64), "2.1", DateTimeOffset.UnixEpoch));
            Sessions.TryReplaceDocuments(Conn, new[]
            {
                new OpenDocument(ActiveKey, "CLOUD", "A", ActiveEpoch, activeDoc, activeDoc ? new ActiveView(View, "V", "FloorPlan") : null),
                new OpenDocument(OtherKey, "CLOUD", "B", 2, !activeDoc),
            });
            Notifier.Register(new ConnectionContext(Conn) { TryPushFrame = _ => true }, SessionId);
            FocusTargetMethod.Register(Registry, Credentials, Handshakes, Bindings, Sessions, Queue, Notifier, Waiters, Cache, deadline);
        }

        public Task<JsonNode?> Call(JsonNode payload, CancellationToken ct = default)
        {
            Assert.True(Registry.TryGet(FocusTargetMethod.Name, out var r));
            return r.Handler(payload, new ConnectionContext("desktop"), ct).AsTask();
        }

        public async Task<string> Code(JsonNode payload)
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(() => Call(payload));
            return e switch { ChannelErrorException c => c.Code, InvalidPayloadException => "INVALID_REQUEST", _ => throw e };
        }

        public async Task<AdapterFocusWorkItem> WaitForWork()
        {
            for (var i = 0; i < 500; i++)
            {
                if (Queue.HasWork(Conn) && Queue.TryTake(Conn) is AdapterFocusWorkItem item) return item;
                await Task.Delay(10);
            }
            throw new TimeoutException("no work queued");
        }

        public void Reply(FocusResult r) => Assert.Equal(AcceptResult.Accepted, Waiters.TryAccept(r.WorkId, Conn, r));

        public async Task<(JsonNode? Ok, string? Code, AdapterFocusWorkItem Work)> Run(JsonNode payload, Func<AdapterFocusWorkItem, FocusResult> make)
        {
            var call = Call(payload);
            var work = await WaitForWork();
            Reply(make(work));
            try { return (await call, null, work); }
            catch (ChannelErrorException e) { return (null, e.Code, work); }
        }
    }

    private static JsonObject Ctx(Guid binding, Guid session, string doc, long epoch) => new()
    {
        ["bindingId"] = binding.ToString("D"), ["sessionId"] = session.ToString("D"), ["documentKey"] = doc, ["epoch"] = epoch, ["revitBuild"] = Build,
    };

    private static JsonObject Request(string key = Key, Guid? targetBinding = null, string targetDoc = ActiveKey, Guid? targetSession = null, long targetEpoch = ActiveEpoch,
        Guid? binding = null, long epoch = ActiveEpoch, string doc = ActiveKey, string view = View, bool camera = false, string[]? extra = null)
    {
        var target = new JsonObject
        {
            ["context"] = Ctx(targetBinding ?? BindingActive, targetSession ?? SessionId, targetDoc, targetEpoch),
            ["viewUniqueId"] = view,
            ["elementUniqueIds"] = new JsonArray("e1", "e2"),
        };
        if (camera) target["camera"] = new JsonObject
        {
            ["eye"] = new JsonObject { ["x"] = 0, ["y"] = 0, ["z"] = 0 }, ["forward"] = new JsonObject { ["x"] = 1, ["y"] = 0, ["z"] = 0 },
            ["up"] = new JsonObject { ["x"] = 0, ["y"] = 0, ["z"] = 1 }, ["coordinateSystem"] = "REVIT_INTERNAL", ["unit"] = "m",
        };
        foreach (var f in extra ?? Array.Empty<string>()) target[f] = "x";
        return new JsonObject
        {
            ["projectId"] = Project.ToString("D"),
            ["idempotencyKey"] = key,
            ["expectedContext"] = Ctx(binding ?? BindingActive, SessionId, doc, epoch),
            ["target"] = target,
        };
    }

    private static Env NewEnv(bool handshake = true, bool enroll = true, bool activeDoc = true, TimeSpan? deadline = null) => new(handshake, enroll, activeDoc, deadline);

    private static FocusResult Applied(AdapterFocusWorkItem w, string? view = null, string[]? warnings = null) =>
        new(w.WorkId, true, null, w.DocumentKey, w.Epoch, view ?? w.ViewUniqueId, new[] { "e1" }, warnings ?? Array.Empty<string>(), 0);

    private static FocusResult Failed(AdapterFocusWorkItem w, string code) =>
        new(w.WorkId, false, code, w.DocumentKey, w.Epoch, null, Array.Empty<string>(), Array.Empty<string>(), 0);

    // ---- ordered checks: each request fails its own check and every later one ----

    [Fact]
    public async Task Check1_invalid_request()
    {
        var e = NewEnv(handshake: false, enroll: false, activeDoc: false);
        var p = Request(extra: new[] { "sheetUniqueId" }, binding: Guid.NewGuid(), epoch: 99);
        p["extra"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(p));
        var noTarget = Request(); noTarget.Remove("target");
        Assert.Equal("INVALID_REQUEST", await e.Code(noTarget));
        var emptyView = Request(view: "");
        Assert.Equal("INVALID_REQUEST", await e.Code(emptyView));
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(key: "not-a-uuid")));
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject()));
    }

    [Fact]
    public async Task Check2_handshake_required()
    {
        var e = NewEnv(handshake: false, enroll: false, activeDoc: false);
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await e.Code(Request(extra: new[] { "sheetUniqueId" }, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check3_device_not_enrolled()
    {
        var e = NewEnv(enroll: false, activeDoc: false);
        Assert.Equal("DEVICE_NOT_ENROLLED", await e.Code(Request(extra: new[] { "sheetUniqueId" }, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Theory]
    [InlineData("sheetUniqueId")]
    [InlineData("viewportUniqueId")]
    public async Task Check4_sheet_or_viewport_is_scope_unsupported(string field)
    {
        var e = NewEnv(activeDoc: false);
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(extra: new[] { field }, binding: Guid.NewGuid(), epoch: 99)));
        Assert.False(e.Queue.HasWork(Conn));
    }

    [Fact]
    public async Task Check5_context_mismatch_wins_over_stale_and_inactive()
    {
        var e = NewEnv(activeDoc: false);
        // no current context for this binding
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(binding: Guid.NewGuid(), targetBinding: Guid.NewGuid(), epoch: 99)));
        // target of another document / binding than expectedContext
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(targetDoc: OtherKey, epoch: 99)));
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(targetBinding: BindingOther, epoch: 99)));
        Assert.False(e.Queue.HasWork(Conn));
    }

    [Fact]
    public async Task Check6_snapshot_stale()
    {
        var e = NewEnv(activeDoc: false);
        Assert.Equal("SNAPSHOT_STALE", await e.Code(Request(epoch: ActiveEpoch + 1)));
    }

    [Fact]
    public async Task Check7_document_not_active()
    {
        var e = NewEnv(activeDoc: false);
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request()));
        Assert.False(e.Queue.HasWork(Conn));
    }

    [Fact]
    public async Task Check8_revit_busy()
    {
        var e = NewEnv();
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        Assert.Equal("REVIT_BUSY", await e.Code(Request()));
    }

    // ---- outcomes ----

    [Fact]
    public async Task Other_session_and_epoch_is_applied_with_warning_and_current_context_is_queued()
    {
        var e = NewEnv();
        var (ok, code, work) = await e.Run(Request(targetSession: OldSession, targetEpoch: 1, camera: true), w => Applied(w));
        Assert.Null(code);
        var result = Assert.IsType<JsonObject>(ok);
        Assert.Equal("APPLIED", result["state"]!.GetValue<string>());
        Assert.Contains("MODEL_CHANGED_SINCE_CAPTURE", result["warnings"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.Equal(ActiveKey, work.DocumentKey);
        Assert.Equal(ActiveEpoch, work.Epoch);
        Assert.Equal(View, work.ViewUniqueId);
        Assert.Equal(new[] { "e1", "e2" }, work.ElementUniqueIds);
        Assert.True(work.HasCamera);
    }

    [Fact]
    public async Task Same_session_and_epoch_has_no_warning_and_no_camera()
    {
        var e = NewEnv();
        var (ok, code, work) = await e.Run(Request(), w => Applied(w));
        Assert.Null(code);
        Assert.Empty(ok!["warnings"]!.AsArray());
        Assert.False(work.HasCamera);
    }

    [Fact]
    public async Task Ack_for_another_view_is_focus_failed()
    {
        var e = NewEnv();
        var (_, code, _) = await e.Run(Request(), w => Applied(w, view: "other-view"));
        Assert.Equal("FOCUS_FAILED", code);
    }

    [Fact]
    public async Task Never_returns_not_found_for_a_missing_target_view()
    {
        var e = NewEnv();
        var (_, code, _) = await e.Run(Request(), w => Failed(w, "TARGET_NOT_FOUND"));
        Assert.Equal("FOCUS_FAILED", code);
    }

    [Fact]
    public async Task No_result_within_deadline_is_deadline_exceeded()
    {
        var e = NewEnv(deadline: TimeSpan.FromMilliseconds(100));
        Assert.Equal("DEADLINE_EXCEEDED", await e.Code(Request()));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Disconnect_during_wait_is_context_mismatch()
    {
        var e = NewEnv();
        var call = e.Call(Request());
        await e.WaitForWork();
        AdapterDisconnect.Handle(Conn, e.Sessions, e.Notifier, e.Queue, e.Waiters);
        var ex = await Assert.ThrowsAsync<ChannelErrorException>(() => call);
        Assert.Equal("CONTEXT_MISMATCH", ex.Code);
    }

    // ---- idempotency ----

    [Fact]
    public async Task Sequential_replay_returns_identical_result_without_second_work()
    {
        var e = NewEnv();
        var (first, _, _) = await e.Run(Request(), w => Applied(w));
        var second = await e.Call(Request());
        Assert.Equal(first!.ToJsonString(), second!.ToJsonString());
        Assert.False(e.Queue.HasWork(Conn));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Concurrent_same_key_same_payload_shares_one_work_item()
    {
        var e = NewEnv();
        var a = e.Call(Request());
        var work = await e.WaitForWork();
        var b = e.Call(Request());
        Assert.False(e.Queue.HasWork(Conn));
        e.Reply(Applied(work));
        Assert.Equal((await a)!.ToJsonString(), (await b)!.ToJsonString());
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Same_key_other_target_conflicts_in_flight_and_after()
    {
        var e = NewEnv();
        var a = e.Call(Request());
        var work = await e.WaitForWork();
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(view: "view-2")));
        e.Reply(Applied(work));
        await a;
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(view: "view-2")));
    }

    [Fact]
    public async Task Failures_are_not_cached_so_retry_runs_again()
    {
        var e = NewEnv();
        var (_, code, _) = await e.Run(Request(), w => Failed(w, "TARGET_NOT_FOUND"));
        Assert.Equal("FOCUS_FAILED", code);
        var (ok, code2, _) = await e.Run(Request(), w => Applied(w));
        Assert.Null(code2);
        Assert.NotNull(ok);
    }

    // ---- hello and logging ----

    [Fact]
    public void Hello_capabilities_do_not_include_focus_target() => Assert.DoesNotContain(FocusTargetMethod.Name, HelloHandler.SupportedCapabilities);

    [Fact]
    public async Task No_console_output_contains_target_values()
    {
        var outWriter = new StringWriter();
        var errWriter = new StringWriter();
        var (oldOut, oldErr) = (Console.Out, Console.Error);
        Console.SetOut(outWriter); Console.SetError(errWriter);
        try
        {
            var e = NewEnv();
            await e.Run(Request(view: "SENTINEL-VIEW"), w => Applied(w));
            await e.Run(Request(key: "88888888-8888-4888-8888-888888888888", view: "SENTINEL-VIEW"), w => Applied(w, view: "wrong"));
        }
        finally { Console.SetOut(oldOut); Console.SetError(oldErr); }
        Assert.DoesNotContain("SENTINEL-VIEW", outWriter.ToString() + errWriter.ToString());
        Assert.DoesNotContain("\"e1\"", outWriter.ToString() + errWriter.ToString());
    }

    // ---- strict parse, canonical hash, shared state ----

    private static JsonObject Cam(JsonObject request) => request["target"]!["camera"]!.AsObject();

    [Fact]
    public async Task Malformed_camera_is_invalid_request_even_without_handshake()
    {
        var e = NewEnv(handshake: false, enroll: false);
        var empty = Request(camera: true); empty["target"]!["camera"] = new JsonObject();
        Assert.Equal("INVALID_REQUEST", await e.Code(empty));
        var missing = Request(camera: true); Cam(missing)["eye"]!.AsObject().Remove("z");
        Assert.Equal("INVALID_REQUEST", await e.Code(missing));
        var extra = Request(camera: true); Cam(extra)["up"]!.AsObject()["w"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(extra));
        var badEnum = Request(camera: true); Cam(badEnum)["unit"] = "ft";
        Assert.Equal("INVALID_REQUEST", await e.Code(badEnum));
        var badNum = Request(camera: true); Cam(badNum)["eye"]!.AsObject()["x"] = "1";
        Assert.Equal("INVALID_REQUEST", await e.Code(badNum));
        var unknown = Request(); unknown["target"]!.AsObject()["bogus"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(unknown));
    }

    private static JsonObject Reorder(JsonObject o)
    {
        var copy = new JsonObject();
        foreach (var (name, value) in o.Reverse())
            copy[name] = value is JsonObject child ? Reorder(child) : value?.DeepClone();
        return copy;
    }

    [Fact]
    public async Task Replay_with_reordered_properties_is_the_same_payload()
    {
        var e = NewEnv();
        var (first, _, _) = await e.Run(Request(camera: true), w => Applied(w));
        var second = await e.Call(Reorder(Request(camera: true)));
        Assert.Equal(first!.ToJsonString(), second!.ToJsonString());
        Assert.False(e.Queue.HasWork(Conn));
    }

    [Fact]
    public async Task Concurrent_local_focus_and_focus_target_share_one_registry()
    {
        var root = Path.Combine(Path.GetTempPath(), "nb-focus-t-" + Guid.NewGuid().ToString("N"));
        try
        {
            var e = NewEnv();
            var captures = new CaptureStore(root, new FakeTimeProvider(DateTimeOffset.UnixEpoch));
            var vid = Guid.Parse("55555555-5555-4555-8555-555555555555");
            var wid = Guid.NewGuid();
            var file = Path.Combine(captures.CreateWorkDirectory(wid), "capture.png");
            File.WriteAllBytes(file, new byte[] { 1 });
            var target = Request()["target"]!.DeepClone();
            captures.Add(new StoredViewpoint(vid, Project, wid, new JsonObject { ["id"] = vid.ToString("D"), ["target"] = target }, file, "s", 1));
            FocusMethods.Register(e.Registry, e.Credentials, e.Handshakes, e.Bindings, e.Sessions, e.Queue, e.Notifier, captures, e.Waiters, e.Cache);

            var local = new JsonObject
            {
                ["path"] = new JsonObject { ["projectId"] = Project.ToString("D") },
                ["header"] = new JsonObject { ["Idempotency-Key"] = Key },
                ["body"] = new JsonObject { ["viewpointId"] = vid.ToString("D"), ["expectedContext"] = Ctx(BindingActive, SessionId, ActiveKey, ActiveEpoch) },
            };
            Assert.True(e.Registry.TryGet(FocusMethods.Name, out var localMethod));
            var a = localMethod.Handler(local, new ConnectionContext("desktop"), default).AsTask();
            var work = await e.WaitForWork();
            Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request()));
            Assert.False(e.Queue.HasWork(Conn));
            e.Reply(Applied(work));
            await a;
        }
        finally { try { Directory.Delete(root, true); } catch (IOException) { } }
    }
}
