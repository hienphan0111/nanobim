using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Handshake;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public sealed class CaptureMethodsTests : IDisposable
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid SessionId = Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid BindingActive = Guid.Parse("33333333-3333-4333-8333-333333333333");
    private static readonly Guid BindingOther = Guid.Parse("44444444-4444-4444-8444-444444444444");
    private const string Conn = "conn-1", ActiveKey = "doc-active", OtherKey = "doc-other", Build = "20250101_1515(x64)", View = "view-1";
    private const long ActiveEpoch = 5;
    private static readonly string[] Refs = { "uid-b", "uid-a" };
    private static readonly byte[] Png = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4 };

    private readonly string _root = Path.Combine(Path.GetTempPath(), "nb-capture-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { try { Directory.Delete(_root, true); } catch (IOException) { } }

    private sealed class FakeClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 11, 6, 8, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class Env
    {
        public readonly DeviceCredentialStore Credentials = new();
        public readonly LocalHandshakeStore Handshakes = new();
        public readonly ProjectBindingStore Bindings = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly AdapterNotifier Notifier = new();
        public readonly WorkWaiters Waiters = new();
        public readonly CaptureStore Captures;
        public readonly FakeClock Clock = new();
        public readonly MethodRegistry Registry = new();
        public int Notifications;

        public Env(string root, bool handshake = true, bool enroll = true, TimeSpan? deadline = null)
        {
            Captures = new CaptureStore(root, Clock);
            if (handshake) Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) Credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            Bindings.Replace(Project, new[] { new ProjectBinding(BindingActive, "CLOUD", ActiveKey), new ProjectBinding(BindingOther, "CLOUD", OtherKey) });
            Sessions.TryAdd(Conn, new AdapterSession(SessionId, 1, 2025, Build, new string('c', 64), "2.1", DateTimeOffset.UnixEpoch));
            Sessions.TryReplaceDocuments(Conn, new[]
            {
                new OpenDocument(ActiveKey, "CLOUD", "A", ActiveEpoch, true, new ActiveView(View, "V", "FloorPlan")),
                new OpenDocument(OtherKey, "CLOUD", "B", 2, false),
            });
            Notifier.Register(new ConnectionContext(Conn) { TryPushFrame = _ => { Interlocked.Increment(ref Notifications); return true; } }, SessionId);
            CaptureMethods.Register(Registry, Credentials, Handshakes, Bindings, Sessions, Queue, Notifier, Captures, Waiters, new IdempotencyKeyStore(), Clock, deadline);
        }

        public Task<JsonNode?> Call(JsonNode payload, CancellationToken ct = default)
        {
            Assert.True(Registry.TryGet(CaptureMethods.Name, out var r));
            return r.Handler(payload, new ConnectionContext("desktop"), ct).AsTask();
        }

        public async Task<string> Code(JsonNode payload)
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(() => Call(payload));
            return e switch { ChannelErrorException c => c.Code, InvalidPayloadException => "INVALID_REQUEST", _ => throw e };
        }

        public async Task<AdapterCaptureWorkItem> WaitForWork()
        {
            for (var i = 0; i < 500; i++)
            {
                if (Queue.HasWork(Conn) && Queue.TryTake(Conn) is AdapterCaptureWorkItem item) return item;
                await Task.Delay(10);
            }
            throw new TimeoutException("no work queued");
        }

        public CaptureResult Result(AdapterCaptureWorkItem w, string? fileName = "capture.png", byte[]? bytes = null, string? failure = null,
            string? doc = null, string? view = null, long? es = null, long? ee = null, JsonObject? camera = null)
        {
            if (fileName is not null && failure is null) File.WriteAllBytes(Path.Combine(w.OutputDirectory, fileName.Replace("\\", "_").Replace(":", "_").Replace("/", "_")), bytes ?? Png);
            return new CaptureResult(w.WorkId, failure is null, failure, doc ?? w.DocumentKey, es ?? w.Epoch, ee ?? w.Epoch, view ?? w.ViewUniqueId,
                failure is null ? fileName : null, failure is null ? 100 : null, failure is null ? 50 : null, camera, new[] { "e1" });
        }

        public void Reply(CaptureResult r) => Assert.Equal(AcceptResult.Accepted, Waiters.TryAccept(r.WorkId, Conn, r));

        public async Task<(JsonNode? Ok, string? Code, AdapterCaptureWorkItem Work)> Run(JsonNode payload, Func<AdapterCaptureWorkItem, CaptureResult> make)
        {
            var call = Call(payload);
            var work = await WaitForWork();
            Reply(make(work));
            try { return (await call, null, work); }
            catch (ChannelErrorException e) { return (null, e.Code, work); }
        }
    }

    private static JsonObject Request(
        string key = "66666666-6666-4666-8666-666666666666", string kind = "EXPLICIT_IDS", string[]? refs = null, bool links = false, string? hash = null,
        Guid? binding = null, long epoch = ActiveEpoch, string doc = ActiveKey, string view = View)
    {
        refs ??= kind == "EXPLICIT_IDS" ? Refs : Array.Empty<string>();
        hash ??= ScopeHash.Compute(kind, refs, null, links, Array.Empty<string>());
        return new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = Project.ToString("D") },
            ["header"] = new JsonObject { ["Idempotency-Key"] = key },
            ["body"] = new JsonObject
            {
                ["expectedContext"] = new JsonObject
                {
                    ["bindingId"] = (binding ?? BindingActive).ToString("D"), ["sessionId"] = SessionId.ToString("D"),
                    ["documentKey"] = doc, ["epoch"] = epoch, ["revitBuild"] = Build,
                },
                ["viewUniqueId"] = view,
                ["scope"] = new JsonObject
                {
                    ["kind"] = kind, ["elementRefs"] = new JsonArray(refs.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
                    ["includeLinks"] = links, ["scopeHash"] = hash,
                },
            },
        };
    }

    private static readonly string BadHash = new('0', 64);
    private Env NewEnv(bool handshake = true, bool enroll = true, TimeSpan? deadline = null) => new(_root, handshake, enroll, deadline);

    private void AssertNoQueuedWork(Env e) { Assert.False(e.Queue.IsBusy(Conn)); Assert.True(!Directory.Exists(_root) || !Directory.EnumerateDirectories(_root).Any()); }

    // ---- ordered checks: each request fails its own check and every later one ----

    [Fact]
    public async Task Check1_invalid_request_first()
    {
        var e = NewEnv(handshake: false, enroll: false);
        e.Queue.TryEnqueue(Conn, new AdapterCaptureWorkItem(Guid.NewGuid(), ActiveKey, 1, View, null, "x"));
        var p = Request(kind: "ALL_MODEL", links: true, hash: BadHash, binding: Guid.NewGuid(), epoch: 99, view: "other");
        p["body"]!["extra"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(p));
        var noView = Request(); ((JsonObject)noView["body"]!).Remove("viewUniqueId");
        Assert.Equal("INVALID_REQUEST", await e.Code(noView));
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject()));
    }

    [Fact]
    public async Task Check2_handshake_required()
    {
        var e = NewEnv(handshake: false, enroll: false);
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await e.Code(Request(kind: "ALL_MODEL", binding: Guid.NewGuid())));
    }

    [Fact]
    public async Task Check3_device_not_enrolled()
    {
        var e = NewEnv(enroll: false);
        Assert.Equal("DEVICE_NOT_ENROLLED", await e.Code(Request(kind: "ALL_MODEL", links: true, hash: BadHash)));
    }

    [Theory]
    [InlineData("ALL_MODEL")]
    [InlineData("LEVEL")]
    [InlineData("SYSTEM")]
    public async Task Check4_scope_kind_unsupported(string kind)
    {
        var e = NewEnv();
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(kind: kind, hash: BadHash, binding: Guid.NewGuid())));
    }

    [Fact]
    public async Task Check4_links_unsupported()
    {
        var e = NewEnv();
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(links: true, hash: BadHash, binding: Guid.NewGuid())));
    }

    [Fact]
    public async Task Check5_element_refs_and_scope_hash()
    {
        var e = NewEnv();
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(refs: Array.Empty<string>(), binding: Guid.NewGuid())));
        var tooMany = Enumerable.Range(0, 1001).Select(i => "u" + i).ToArray();
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(refs: tooMany, binding: Guid.NewGuid())));
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(kind: "ACTIVE_VIEW", refs: new[] { "x" }, binding: Guid.NewGuid())));
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check6_no_matching_context()
    {
        var e = NewEnv();
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(binding: Guid.NewGuid(), epoch: 99, view: "other")));
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(doc: "nope", epoch: 99)));
    }

    [Fact]
    public async Task Check7_snapshot_stale()
    {
        var e = NewEnv();
        Assert.Equal("SNAPSHOT_STALE", await e.Code(Request(epoch: ActiveEpoch + 1, view: "other")));
    }

    [Fact]
    public async Task Check8_document_not_active_or_other_view()
    {
        var e = NewEnv();
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(binding: BindingOther, doc: OtherKey, epoch: 2)));
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(view: "other")));
        e.Queue.TryEnqueue(Conn, new AdapterCaptureWorkItem(Guid.NewGuid(), ActiveKey, 1, View, null, "x"));
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(view: "other")));
    }

    [Fact]
    public async Task Check9_revit_busy()
    {
        var e = NewEnv();
        e.Queue.TryEnqueue(Conn, new AdapterCaptureWorkItem(Guid.NewGuid(), ActiveKey, 1, View, null, "x"));
        Assert.Equal("REVIT_BUSY", await e.Code(Request()));
        Assert.Equal(0, e.Notifications);
    }

    // ---- run ----

    [Theory]
    [InlineData("SELECTED_ELEMENTS", null)]
    [InlineData("ACTIVE_VIEW", new string[0])]
    [InlineData("EXPLICIT_IDS", new[] { "uid-a", "uid-b" })]
    public async Task Queues_work_for_scope_and_returns_a_valid_viewpoint(string kind, string[]? expectedRefs)
    {
        var e = NewEnv();
        var camera = JsonNode.Parse("""{"eye":{"x":1,"y":2,"z":3},"forward":{"x":0,"y":1,"z":0},"up":{"x":0,"y":0,"z":1},"coordinateSystem":"REVIT_INTERNAL","unit":"m"}""")!.AsObject();
        var request = Request(kind: kind, refs: kind == "EXPLICIT_IDS" ? new[] { "uid-b", "uid-a", "uid-b" } : null);
        var (ok, code, work) = await e.Run(request, w => e.Result(w, camera: camera));
        Assert.Null(code);
        Assert.Equal(expectedRefs, work.ElementRefs?.ToArray());
        Assert.Equal(1, e.Notifications);
        Assert.Equal(View, work.ViewUniqueId);
        var vp = ok!.AsObject();
        AssertMatchesSchema(vp);
        Assert.Equal("REVIT_CAPTURE", (string?)vp["sourceKind"]);
        Assert.Equal("2026-11-06T08:00:00.000Z", (string?)vp["capturedAt"]);
        Assert.True(JsonNode.DeepEquals(request["body"]!["expectedContext"], vp["target"]!["context"]));
        Assert.Equal(View, (string?)vp["target"]!["viewUniqueId"]);
        Assert.True(JsonNode.DeepEquals(camera, vp["target"]!["camera"]));
        Assert.Equal(Convert.ToHexString(SHA256.HashData(Png)).ToLowerInvariant(), (string?)vp["imageSha256"]);
        var stored = e.Captures.TryGet(Guid.Parse((string)vp["id"]!));
        Assert.NotNull(stored);
        Assert.True(File.Exists(stored.FilePath));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Camera_is_omitted_when_null()
    {
        var e = NewEnv();
        var (ok, _, _) = await e.Run(Request(), w => e.Result(w));
        Assert.False(ok!["target"]!.AsObject().ContainsKey("camera"));
        AssertMatchesSchema(ok.AsObject());
    }

    [Fact]
    public async Task Timeout_gives_deadline_exceeded_and_deletes_directory()
    {
        var e = NewEnv(deadline: TimeSpan.FromMilliseconds(100));
        var call = e.Call(Request());
        var work = await e.WaitForWork();
        Assert.True(Directory.Exists(work.OutputDirectory));
        var ex = await Assert.ThrowsAsync<ChannelErrorException>(() => call);
        Assert.Equal("DEADLINE_EXCEEDED", ex.Code);
        Assert.False(Directory.Exists(work.OutputDirectory));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    [Fact]
    public async Task Adapter_disconnect_fails_promptly_with_context_mismatch()
    {
        var e = NewEnv(deadline: TimeSpan.FromSeconds(20));
        var call = e.Call(Request());
        var work = await e.WaitForWork();
        var sw = System.Diagnostics.Stopwatch.StartNew();
        AdapterDisconnect.Handle(Conn, e.Sessions, e.Notifier, e.Queue, e.Waiters);
        var ex = await Assert.ThrowsAsync<ChannelErrorException>(() => call);
        Assert.Equal("CONTEXT_MISMATCH", ex.Code);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5));
        Assert.False(Directory.Exists(work.OutputDirectory));
    }

    [Theory]
    [InlineData("..\\x.png")]
    [InlineData("C:\\x.png")]
    [InlineData("sub\\x.png")]
    [InlineData("sub/x.png")]
    [InlineData("../x.png")]
    [InlineData("/etc/x.png")]
    [InlineData("a:b.png")]
    public async Task Unsafe_file_name_is_capture_failed_and_nothing_outside_is_read(string fileName)
    {
        var e = NewEnv();
        var (_, code, work) = await e.Run(Request(), w =>
        {
            // A real PNG exists outside the directory under the traversal target.
            File.WriteAllBytes(Path.Combine(_root, "x.png"), Png);
            return e.Result(w, fileName: fileName) with { FileName = fileName };
        });
        Assert.Equal("CAPTURE_FAILED", code);
        Assert.False(Directory.Exists(work.OutputDirectory));
    }

    [Fact]
    public async Task Symlinked_image_is_capture_failed_and_its_target_is_not_read()
    {
        var e = NewEnv();
        var outside = Path.Combine(_root, "outside.png");
        var (_, code, work) = await e.Run(Request(), w =>
        {
            Directory.CreateDirectory(_root);
            File.WriteAllBytes(outside, Png);
            File.CreateSymbolicLink(Path.Combine(w.OutputDirectory, "capture.png"), outside);
            return e.Result(w, fileName: null) with { FileName = "capture.png" };
        });
        Assert.Equal("CAPTURE_FAILED", code);
        Assert.False(Directory.Exists(work.OutputDirectory));
        Assert.True(File.Exists(outside));
    }

    [Fact]
    public async Task Explicit_refs_are_counted_after_dedup()
    {
        var e = NewEnv();
        var refs = Enumerable.Range(0, 1000).Select(i => "u" + i).Append("u0").ToArray();
        var (ok, code, work) = await e.Run(Request(refs: refs), w => e.Result(w));
        Assert.Null(code);
        Assert.NotNull(ok);
        Assert.Equal(1000, work.ElementRefs!.Count);
    }

    [Fact]
    public async Task Missing_file_is_capture_failed()
    {
        var e = NewEnv();
        var (_, code, work) = await e.Run(Request(), w => e.Result(w) with { FileName = "other.png" });
        Assert.Equal("CAPTURE_FAILED", code);
        Assert.False(Directory.Exists(work.OutputDirectory));
    }

    [Fact]
    public async Task Missing_png_signature_is_capture_failed()
    {
        var e = NewEnv();
        var (_, code, work) = await e.Run(Request(), w => e.Result(w, bytes: new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9 }));
        Assert.Equal("CAPTURE_FAILED", code);
        Assert.False(Directory.Exists(work.OutputDirectory));
    }

    [Fact]
    public async Task Empty_file_is_capture_failed()
    {
        var e = NewEnv();
        var (_, code, _) = await e.Run(Request(), w => e.Result(w, bytes: Array.Empty<byte>()));
        Assert.Equal("CAPTURE_FAILED", code);
    }

    [Fact]
    public async Task File_over_8_mib_is_capture_failed_and_exactly_8_mib_is_accepted()
    {
        var e = NewEnv();
        var big = new byte[8 * 1024 * 1024 + 1];
        Png.CopyTo(big, 0);
        var (_, code, work) = await e.Run(Request(), w => e.Result(w, bytes: big));
        Assert.Equal("CAPTURE_FAILED", code);
        Assert.False(Directory.Exists(work.OutputDirectory));

        var exact = new byte[8 * 1024 * 1024];
        Png.CopyTo(exact, 0);
        var (ok, code2, _) = await e.Run(Request(key: "66666666-6666-4666-8666-666666666667"), w => e.Result(w, bytes: exact));
        Assert.Null(code2);
        Assert.NotNull(ok);
    }

    [Theory]
    [InlineData("doc")]
    [InlineData("view")]
    [InlineData("start")]
    [InlineData("end")]
    public async Task Result_not_matching_request_is_snapshot_stale(string what)
    {
        var e = NewEnv();
        var (_, code, work) = await e.Run(Request(), w => what switch
        {
            "doc" => e.Result(w, doc: "other"),
            "view" => e.Result(w, view: "other"),
            "start" => e.Result(w, es: ActiveEpoch + 1),
            _ => e.Result(w, ee: ActiveEpoch + 1),
        });
        Assert.Equal("SNAPSHOT_STALE", code);
        Assert.False(Directory.Exists(work.OutputDirectory));
    }

    [Theory]
    [InlineData("STALE", "SNAPSHOT_STALE")]
    [InlineData("DOCUMENT_CLOSED", "CONTEXT_MISMATCH")]
    [InlineData("DOCUMENT_NOT_ACTIVE", "CONTEXT_MISMATCH")]
    [InlineData("VIEW_NOT_ACTIVE", "CONTEXT_MISMATCH")]
    [InlineData("VIEW_NOT_CAPTURABLE", "CAPTURE_FAILED")]
    [InlineData("EXPORT_FAILED", "CAPTURE_FAILED")]
    [InlineData("TOO_LARGE", "CAPTURE_FAILED")]
    public async Task Failed_codes_map_and_directory_is_deleted(string failure, string expected)
    {
        var e = NewEnv();
        var (_, code, work) = await e.Run(Request(), w => e.Result(w, failure: failure));
        Assert.Equal(expected, code);
        Assert.False(Directory.Exists(work.OutputDirectory));
        Assert.False(e.Queue.IsBusy(Conn));
    }

    // ---- idempotency ----

    [Fact]
    public async Task Replay_returns_identical_viewpoint_without_enqueuing()
    {
        var e = NewEnv();
        var (first, _, _) = await e.Run(Request(), w => e.Result(w));
        var again = await e.Call(Request(refs: new[] { "uid-a", "uid-b", "uid-a" }, hash: null));
        Assert.True(JsonNode.DeepEquals(first, again));
        Assert.False(e.Queue.IsBusy(Conn));
        Assert.Equal(1, e.Notifications);
    }

    [Fact]
    public async Task Different_payload_under_same_key_conflicts()
    {
        var e = NewEnv();
        await e.Run(Request(), w => e.Result(w));
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(kind: "ACTIVE_VIEW")));
    }

    [Fact]
    public async Task Replay_of_evicted_viewpoint_is_not_found()
    {
        var e = NewEnv();
        var (first, _, _) = await e.Run(Request(), w => e.Result(w));
        e.Captures.Remove(Guid.Parse((string)first!["id"]!));
        Assert.Equal("NOT_FOUND", await e.Code(Request()));
    }

    [Fact]
    public async Task Failed_capture_does_not_remember_the_key()
    {
        var e = NewEnv();
        await e.Run(Request(), w => e.Result(w, failure: "EXPORT_FAILED"));
        var (ok, code, _) = await e.Run(Request(), w => e.Result(w));
        Assert.Null(code);
        Assert.NotNull(ok);
    }

    [Fact]
    public async Task Concurrent_calls_with_one_key_run_one_capture()
    {
        var e = NewEnv();
        var first = e.Call(Request());
        var work = await e.WaitForWork();
        var second = e.Call(Request());
        e.Reply(e.Result(work));
        var a = await first;
        var b = await second;
        Assert.True(JsonNode.DeepEquals(a, b));
        Assert.Equal(1, e.Notifications);
        var conflict = await Assert.ThrowsAsync<ChannelErrorException>(() => e.Call(Request(kind: "ACTIVE_VIEW")));
        Assert.Equal("IDEMPOTENCY_CONFLICT", conflict.Code);
    }

    [Fact]
    public async Task Different_key_while_running_is_revit_busy()
    {
        var e = NewEnv();
        var first = e.Call(Request());
        var work = await e.WaitForWork();
        // Taken (running) work still counts as busy.
        Assert.Equal("REVIT_BUSY", await e.Code(Request(key: "66666666-6666-4666-8666-666666666668")));
        e.Reply(e.Result(work));
        await first;
    }

    [Fact]
    public async Task The_21st_capture_evicts_the_oldest_and_deletes_its_file()
    {
        var e = NewEnv();
        string? oldest = null;
        for (var i = 0; i < 21; i++)
        {
            var (ok, code, _) = await e.Run(Request(key: $"77777777-7777-4777-8777-{i:D12}"), w => e.Result(w));
            Assert.Null(code);
            oldest ??= e.Captures.TryGet(Guid.Parse((string)ok!["id"]!))!.FilePath;
        }
        Assert.False(File.Exists(oldest));
        Assert.Equal(20, Directory.EnumerateDirectories(_root).Count());
    }

    [Fact]
    public void Capability_is_advertised_and_method_is_desktop_only()
    {
        Assert.Contains(CaptureMethods.Name, HelloHandler.SupportedCapabilities);
        var reg = Program.BuildDesktopRegistry(new FixedHash(), new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), new AdapterSessionRegistry(), TimeProvider.System,
            captures: new CaptureStore(_root, TimeProvider.System));
        Assert.True(reg.TryGet(CaptureMethods.Name, out _));
        Assert.False(Program.BuildAddinRegistry(new AdapterSessionRegistry()).TryGet(CaptureMethods.Name, out _));
    }

    private sealed class FixedHash : IBuildHashProvider { public string BuildHash { get; } = Fixtures.ExpectedHash; }

    private static void AssertMatchesSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "viewpoint.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }
}
