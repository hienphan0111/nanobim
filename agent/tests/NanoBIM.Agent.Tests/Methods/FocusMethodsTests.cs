using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Captures;
using NanoBIM.Agent.Tests.Handshake;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public sealed class FocusMethodsTests : IDisposable
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid SessionId = Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid BindingActive = Guid.Parse("33333333-3333-4333-8333-333333333333");
    private static readonly Guid BindingOther = Guid.Parse("44444444-4444-4444-8444-444444444444");
    private static readonly Guid VpId = Guid.Parse("55555555-5555-4555-8555-555555555555");
    private const string Conn = "conn-1", ActiveKey = "doc-active", OtherKey = "doc-other", Build = "20250101_1515(x64)", View = "view-1";
    private const string Key = "66666666-6666-4666-8666-666666666666";
    private const long ActiveEpoch = 5;

    private readonly string _root = Path.Combine(Path.GetTempPath(), "nb-focus-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { try { Directory.Delete(_root, true); } catch (IOException) { } }

    private sealed class Env
    {
        public readonly DeviceCredentialStore Credentials = new();
        public readonly LocalHandshakeStore Handshakes = new();
        public readonly ProjectBindingStore Bindings = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly AdapterNotifier Notifier = new();
        public readonly WorkWaiters Waiters = new();
        public readonly FakeTimeProvider Time = new(new DateTimeOffset(2026, 11, 7, 0, 0, 0, TimeSpan.Zero));
        public readonly CaptureStore Captures;
        public readonly MethodRegistry Registry = new();
        public int Notifications;

        public Env(string root, bool handshake, bool enroll, bool activeDoc, TimeSpan? deadline)
        {
            Captures = new CaptureStore(root, Time);
            if (handshake) Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) Credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            Bindings.Replace(Project, new[] { new ProjectBinding(BindingActive, "CLOUD", ActiveKey), new ProjectBinding(BindingOther, "CLOUD", OtherKey) });
            Sessions.TryAdd(Conn, new AdapterSession(SessionId, 1, 2025, Build, new string('c', 64), "2.1", DateTimeOffset.UnixEpoch));
            Sessions.TryReplaceDocuments(Conn, new[]
            {
                new OpenDocument(ActiveKey, "CLOUD", "A", ActiveEpoch, activeDoc, activeDoc ? new ActiveView(View, "V", "FloorPlan") : null),
                new OpenDocument(OtherKey, "CLOUD", "B", 2, !activeDoc),
            });
            Notifier.Register(new ConnectionContext(Conn) { TryPushFrame = _ => { Interlocked.Increment(ref Notifications); return true; } }, SessionId);
            FocusMethods.Register(Registry, Credentials, Handshakes, Bindings, Sessions, Queue, Notifier, Captures, Waiters, new FocusResultCache(), deadline);
        }

        public Task<JsonNode?> Call(JsonNode payload, CancellationToken ct = default)
        {
            Assert.True(Registry.TryGet(FocusMethods.Name, out var r));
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

        public void Store(Guid? id = null, Guid? project = null, Guid? binding = null, string doc = ActiveKey, long epoch = ActiveEpoch, Guid? session = null, bool camera = false)
        {
            var vid = id ?? VpId;
            var wid = Guid.NewGuid();
            var dir = Captures.CreateWorkDirectory(wid);
            var file = Path.Combine(dir, "capture.png");
            File.WriteAllBytes(file, new byte[] { 1 });
            var target = new JsonObject
            {
                ["context"] = new JsonObject
                {
                    ["bindingId"] = (binding ?? BindingActive).ToString("D"), ["sessionId"] = (session ?? SessionId).ToString("D"),
                    ["documentKey"] = doc, ["epoch"] = epoch, ["revitBuild"] = Build,
                },
                ["viewUniqueId"] = View,
                ["elementUniqueIds"] = new JsonArray("e1", "e2"),
            };
            if (camera) target["camera"] = new JsonObject { ["x"] = 1 };
            var vp = new JsonObject { ["id"] = vid.ToString("D"), ["target"] = target };
            Captures.Add(new StoredViewpoint(vid, project ?? Project, wid, vp, file, "s", 1));
        }
    }

    private static JsonObject Request(string key = Key, Guid? vp = null, Guid? binding = null, long epoch = ActiveEpoch, string doc = ActiveKey, string? token = null)
    {
        var body = new JsonObject
        {
            ["viewpointId"] = (vp ?? VpId).ToString("D"),
            ["expectedContext"] = new JsonObject
            {
                ["bindingId"] = (binding ?? BindingActive).ToString("D"), ["sessionId"] = SessionId.ToString("D"),
                ["documentKey"] = doc, ["epoch"] = epoch, ["revitBuild"] = Build,
            },
        };
        if (token is not null) body["reconciliationToken"] = token;
        return new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = Project.ToString("D") },
            ["header"] = new JsonObject { ["Idempotency-Key"] = key },
            ["body"] = body,
        };
    }

    private Env NewEnv(bool handshake = true, bool enroll = true, bool activeDoc = true, TimeSpan? deadline = null) => new(_root, handshake, enroll, activeDoc, deadline);

    private static FocusResult Applied(AdapterFocusWorkItem w, string? view = null, string? doc = null, long? epoch = null, string[]? warnings = null) =>
        new(w.WorkId, true, null, doc ?? w.DocumentKey, epoch ?? w.Epoch, view ?? w.ViewUniqueId, new[] { "e1" }, warnings ?? Array.Empty<string>(), 0);

    private static FocusResult Failed(AdapterFocusWorkItem w, string code) =>
        new(w.WorkId, false, code, w.DocumentKey, w.Epoch, null, Array.Empty<string>(), Array.Empty<string>(), 0);

    // ---- ordered checks: each request fails its own check and every later one ----

    [Fact]
    public async Task Check1_invalid_request()
    {
        var e = NewEnv(handshake: false, enroll: false, activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        var p = Request(token: "t", binding: Guid.NewGuid(), epoch: 99);
        p["body"]!["extra"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(p));
        var noId = Request(); ((JsonObject)noId["body"]!).Remove("viewpointId");
        Assert.Equal("INVALID_REQUEST", await e.Code(noId));
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject()));
    }

    [Fact]
    public async Task Check2_handshake_required()
    {
        var e = NewEnv(handshake: false, enroll: false, activeDoc: false);
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await e.Code(Request(token: "t", binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check3_device_not_enrolled()
    {
        var e = NewEnv(enroll: false, activeDoc: false);
        Assert.Equal("DEVICE_NOT_ENROLLED", await e.Code(Request(token: "t", binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check4_reconciliation_token_unsupported()
    {
        var e = NewEnv(activeDoc: false);
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(token: "t", binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check5_not_found()
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        Assert.Equal("NOT_FOUND", await e.Code(Request(binding: Guid.NewGuid(), epoch: 99)));
        e.Store(project: Guid.NewGuid()); // another project's viewpoint is not found either
        Assert.Equal("NOT_FOUND", await e.Code(Request(binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check5_expired_viewpoint_is_not_found()
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        e.Store();
        e.Time.Advance(CaptureStore.Ttl + TimeSpan.FromSeconds(1));
        Assert.Equal("NOT_FOUND", await e.Code(Request(binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check6_context_mismatch_no_current_context()
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        e.Store();
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(binding: Guid.NewGuid(), epoch: 99)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Check6_stored_binding_or_document_differs(bool binding)
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        if (binding) e.Store(binding: BindingOther); else e.Store(doc: OtherKey);
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(epoch: 99)));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Stored_binding_or_document_differs_queues_no_work(bool binding)
    {
        var e = NewEnv();
        if (binding) e.Store(binding: BindingOther); else e.Store(doc: OtherKey);
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request()));
        Assert.False(e.Queue.IsBusy(Conn));
        Assert.Equal(0, e.Notifications);
    }

    [Fact]
    public async Task Check7_snapshot_stale()
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        e.Store();
        Assert.Equal("SNAPSHOT_STALE", await e.Code(Request(epoch: 99)));
    }

    [Fact]
    public async Task Check8_document_not_active()
    {
        var e = NewEnv(activeDoc: false);
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(Guid.NewGuid(), ActiveKey, 1, View, Array.Empty<string>(), false));
        e.Store();
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request()));
    }

    [Fact]
    public async Task Check9_revit_busy()
    {
        var e = NewEnv();
        var other = Guid.NewGuid();
        e.Queue.TryEnqueue(Conn, new AdapterFocusWorkItem(other, ActiveKey, 1, View, Array.Empty<string>(), false));
        e.Store();
        Assert.Equal("REVIT_BUSY", await e.Code(Request()));
        Assert.Equal(other, e.Queue.Find(other)!.Value.Item.WorkId);
    }

    // ---- the method ----

    [Fact]
    public async Task Applied_queues_item_and_returns_schema_valid_result()
    {
        var e = NewEnv();
        e.Store(camera: true);
        var (ok, code, work) = await e.Run(Request(), w => Applied(w, epoch: 6));
        Assert.Null(code);
        Assert.Equal(View, work.ViewUniqueId);
        Assert.Equal(new[] { "e1", "e2" }, work.ElementUniqueIds);
        Assert.True(work.HasCamera);
        Assert.True(e.Notifications >= 1);
        var r = ok!.AsObject();
        AssertMatchesSchema(r);
        Assert.Equal("APPLIED", (string?)r["state"]);
        Assert.Equal(6, (long?)r["actualContext"]!["epoch"]);
        Assert.Equal(BindingActive.ToString("D"), (string?)r["actualContext"]!["bindingId"]);
        Assert.Empty(r["warnings"]!.AsArray());
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task HasCamera_false_without_camera()
    {
        var e = NewEnv();
        e.Store();
        var (_, _, work) = await e.Run(Request(), w => Applied(w));
        Assert.False(work.HasCamera);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Older_epoch_or_other_session_adds_model_changed_warning_once(bool epochChanged)
    {
        var e = NewEnv();
        if (epochChanged) e.Store(epoch: 2); else e.Store(session: Guid.NewGuid());
        var (ok, code, _) = await e.Run(Request(), w => Applied(w, warnings: new[] { "CAMERA_NOT_RESTORED", "MODEL_CHANGED_SINCE_CAPTURE" }));
        Assert.Null(code);
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED", "MODEL_CHANGED_SINCE_CAPTURE" }, ok!["warnings"]!.AsArray().Select(n => (string?)n).ToArray());
        AssertMatchesSchema(ok.AsObject());
    }

    [Fact]
    public async Task Model_changed_warning_follows_addin_warnings()
    {
        var e = NewEnv();
        e.Store(epoch: 2);
        var (ok, _, _) = await e.Run(Request(), w => Applied(w, warnings: new[] { "ELEMENTS_NOT_FOUND" }));
        Assert.Equal(new[] { "ELEMENTS_NOT_FOUND", "MODEL_CHANGED_SINCE_CAPTURE" }, ok!["warnings"]!.AsArray().Select(n => (string?)n).ToArray());
    }

    [Theory]
    [InlineData("view")]
    [InlineData("doc")]
    public async Task Applied_with_wrong_view_or_document_is_focus_failed(string what)
    {
        var e = NewEnv();
        e.Store();
        var (_, code, _) = await e.Run(Request(), w => what == "view" ? Applied(w, view: "other") : Applied(w, doc: OtherKey));
        Assert.Equal("FOCUS_FAILED", code);
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Theory]
    [InlineData("STALE", "SNAPSHOT_STALE")]
    [InlineData("DOCUMENT_CLOSED", "CONTEXT_MISMATCH")]
    [InlineData("DOCUMENT_NOT_ACTIVE", "CONTEXT_MISMATCH")]
    [InlineData("TARGET_NOT_FOUND", "FOCUS_FAILED")]
    [InlineData("VIEW_NOT_OPENABLE", "FOCUS_FAILED")]
    [InlineData("VIEW_NOT_ACTIVE", "FOCUS_FAILED")]
    public async Task Failure_codes_map(string failure, string expected)
    {
        var e = NewEnv();
        e.Store();
        var (_, code, _) = await e.Run(Request(), w => Failed(w, failure));
        Assert.Equal(expected, code);
    }

    [Fact]
    public async Task No_result_within_deadline_is_deadline_exceeded()
    {
        var e = NewEnv(deadline: TimeSpan.FromMilliseconds(100));
        e.Store();
        Assert.Equal("DEADLINE_EXCEEDED", await e.Code(Request()));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Disconnect_during_wait_is_context_mismatch()
    {
        var e = NewEnv();
        e.Store();
        var call = e.Call(Request());
        await e.WaitForWork();
        AdapterDisconnect.Handle(Conn, e.Sessions, e.Notifier, e.Queue, e.Waiters);
        var ex = await Assert.ThrowsAsync<ChannelErrorException>(() => call);
        Assert.Equal("CONTEXT_MISMATCH", ex.Code);
    }

    // ---- idempotency ----

    [Fact]
    public async Task Sequential_replay_returns_stored_result_without_second_work()
    {
        var e = NewEnv();
        e.Store();
        var (first, _, _) = await e.Run(Request(), w => Applied(w));
        var second = await e.Call(Request());
        Assert.Equal(first!.ToJsonString(), second!.ToJsonString());
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Concurrent_replay_shares_one_work_item()
    {
        var e = NewEnv();
        e.Store();
        var a = e.Call(Request());
        var work = await e.WaitForWork();
        var b = e.Call(Request());
        Assert.False(e.Queue.HasWork(Conn));
        e.Reply(Applied(work));
        var (ra, rb) = (await a, await b);
        Assert.Equal(ra!.ToJsonString(), rb!.ToJsonString());
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Same_key_other_payload_conflicts_in_flight_and_after()
    {
        var e = NewEnv();
        e.Store();
        var a = e.Call(Request());
        var work = await e.WaitForWork();
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(epoch: 6)));
        e.Reply(Applied(work));
        await a;
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(epoch: 6)));
    }

    [Fact]
    public async Task Failures_leave_no_entry_so_retry_runs_again()
    {
        var e = NewEnv();
        e.Store();
        var (_, code, _) = await e.Run(Request(), w => Failed(w, "TARGET_NOT_FOUND"));
        Assert.Equal("FOCUS_FAILED", code);
        var (ok, code2, _) = await e.Run(Request(), w => Applied(w));
        Assert.Null(code2);
        Assert.NotNull(ok);
    }

    [Fact]
    public void Hello_capabilities_include_focus() => Assert.Contains("local.focusViewpoint", HelloHandler.SupportedCapabilities);

    private static void AssertMatchesSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "focus-result.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }
}
