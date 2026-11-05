using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Handshake;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class SnapshotMethodsTests
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid SessionId = Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid BindingActive = Guid.Parse("33333333-3333-4333-8333-333333333333");
    private static readonly Guid BindingOther = Guid.Parse("44444444-4444-4444-8444-444444444444");
    private const string Conn = "conn-1", ActiveKey = "doc-active", OtherKey = "doc-other", Build = "20250101_1515(x64)";
    private const long ActiveEpoch = 5, OtherEpoch = 2;
    private static readonly string[] Refs = { "uid-b", "uid-a" };
    private static readonly string[] Fields = { "builtin:ALL_MODEL_MARK", "shared:8f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" };

    private sealed class Env
    {
        public readonly DeviceCredentialStore Credentials = new();
        public readonly LocalHandshakeStore Handshakes = new();
        public readonly ProjectBindingStore Bindings = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly AdapterNotifier Notifier = new();
        public readonly SnapshotStore Snapshots = new();
        public readonly MethodRegistry Registry = new();
        public int Notifications;

        public Env(bool handshake = true, bool enroll = true)
        {
            if (handshake) Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) Credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            Bindings.Replace(Project, new[] { new ProjectBinding(BindingActive, "CLOUD", ActiveKey), new ProjectBinding(BindingOther, "CLOUD", OtherKey) });
            Sessions.TryAdd(Conn, new AdapterSession(SessionId, 1, 2025, Build, new string('c', 64), "2.1", DateTimeOffset.UnixEpoch));
            Sessions.TryReplaceDocuments(Conn, new[]
            {
                new OpenDocument(ActiveKey, "CLOUD", "A", ActiveEpoch, true),
                new OpenDocument(OtherKey, "CLOUD", "B", OtherEpoch, false),
            });
            Notifier.Register(new ConnectionContext(Conn) { TryPushFrame = _ => { Interlocked.Increment(ref Notifications); return true; } }, SessionId);
            SnapshotMethods.Register(Registry, Credentials, Handshakes, Bindings, Sessions, Queue, Notifier, Snapshots, new IdempotencyKeyStore(), new HmacSnapshotCursorCodec());
        }

        public async Task<JsonNode?> Start(JsonNode payload)
        {
            Assert.True(Registry.TryGet(SnapshotMethods.StartName, out var r));
            return await r.Handler(payload, new ConnectionContext("desktop"), CancellationToken.None);
        }

        public async Task<string> Code(JsonNode payload)
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(() => Start(payload));
            return e switch { ChannelErrorException c => c.Code, InvalidPayloadException => "INVALID_REQUEST", _ => throw e };
        }

        public void EnqueueBusy() => Assert.True(Queue.TryEnqueue(Conn, new AdapterWorkItem(Guid.NewGuid(), ActiveKey, 1, new JsonObject(), new[] { "f" })));
    }

    private static JsonObject Request(
        string key = "key-1", string kind = "EXPLICIT_IDS", string[]? refs = null, bool links = false, string? hash = null,
        Guid? binding = null, long epoch = ActiveEpoch, string doc = ActiveKey, Guid? project = null, string[]? fields = null)
    {
        refs ??= kind == "EXPLICIT_IDS" ? Refs : Array.Empty<string>();
        fields ??= Fields;
        hash ??= ScopeHash.Compute(kind, refs, null, links, fields);
        return new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = (project ?? Project).ToString("D") },
            ["header"] = new JsonObject { ["Idempotency-Key"] = key },
            ["body"] = new JsonObject
            {
                ["expectedContext"] = new JsonObject
                {
                    ["bindingId"] = (binding ?? BindingActive).ToString("D"), ["sessionId"] = SessionId.ToString("D"),
                    ["documentKey"] = doc, ["epoch"] = epoch, ["revitBuild"] = Build,
                },
                ["scope"] = new JsonObject
                {
                    ["kind"] = kind, ["elementRefs"] = new JsonArray(refs.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
                    ["includeLinks"] = links, ["scopeHash"] = hash,
                },
                ["fields"] = new JsonArray(fields.Select(f => (JsonNode?)JsonValue.Create(f)).ToArray()),
            },
        };
    }

    private static readonly string BadHash = new('0', 64);

    // Each request below fails its own check and every later one, so the asserted code proves the order.

    [Fact]
    public async Task Check1_strict_payload()
    {
        var e = new Env(handshake: false, enroll: false);
        e.EnqueueBusy();
        var p = Request(kind: "ALL_MODEL", links: true, hash: BadHash, binding: Guid.NewGuid(), epoch: 99);
        p["body"]!["extra"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(p));
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject()));
        var noKey = Request(); noKey["header"] = new JsonObject();
        Assert.Equal("INVALID_REQUEST", await e.Code(noKey));
        var badField = Request(fields: new[] { "builtin:lower" });
        Assert.Equal("INVALID_REQUEST", await e.Code(badField));
    }

    [Fact]
    public async Task Check2_handshake_required()
    {
        var e = new Env(handshake: false, enroll: false);
        e.EnqueueBusy();
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await e.Code(Request(kind: "LEVEL", refs: new[] { "x" }, links: true, hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check3_device_not_enrolled()
    {
        var e = new Env(enroll: false);
        e.EnqueueBusy();
        Assert.Equal("DEVICE_NOT_ENROLLED", await e.Code(Request(kind: "SYSTEM", refs: new[] { "x" }, links: true, hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check4_scope_unsupported()
    {
        var e = new Env();
        e.EnqueueBusy();
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(kind: "ALL_MODEL", refs: new[] { "x" }, hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
        Assert.Equal("SCOPE_UNSUPPORTED", await e.Code(Request(kind: "EXPLICIT_IDS", refs: Array.Empty<string>(), links: true, hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check5_refs_must_match_kind()
    {
        var e = new Env();
        e.EnqueueBusy();
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(kind: "EXPLICIT_IDS", refs: Array.Empty<string>(), hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(kind: "ACTIVE_VIEW", refs: new[] { "x" }, hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check6_scope_hash()
    {
        var e = new Env();
        e.EnqueueBusy();
        Assert.Equal("INVALID_REQUEST", await e.Code(Request(hash: BadHash, binding: Guid.NewGuid(), epoch: 99)));
    }

    [Fact]
    public async Task Check7_context_mismatch()
    {
        var e = new Env();
        e.EnqueueBusy();
        Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(kind: "ACTIVE_VIEW", binding: Guid.NewGuid(), epoch: 99, doc: OtherKey)));
    }

    [Fact]
    public async Task Check8_snapshot_stale()
    {
        var e = new Env();
        e.EnqueueBusy();
        // Not the active document and busy as well, but the epoch differs first.
        Assert.Equal("SNAPSHOT_STALE", await e.Code(Request(kind: "ACTIVE_VIEW", binding: BindingOther, doc: OtherKey, epoch: 99)));
    }

    [Fact]
    public async Task Check9_active_document_for_selection_and_view()
    {
        var e = new Env();
        e.EnqueueBusy();
        foreach (var kind in new[] { "ACTIVE_VIEW", "SELECTED_ELEMENTS" })
            Assert.Equal("CONTEXT_MISMATCH", await e.Code(Request(kind: kind, binding: BindingOther, doc: OtherKey, epoch: OtherEpoch)));
    }

    [Fact]
    public async Task Check10_revit_busy_is_retryable_through_the_channel()
    {
        var e = new Env();
        e.EnqueueBusy();
        Assert.Equal("REVIT_BUSY", await e.Code(Request()));
    }

    [Fact]
    public async Task Explicit_ids_may_target_a_non_active_document()
    {
        var e = new Env();
        var r = (JsonObject)(await e.Start(Request(binding: BindingOther, doc: OtherKey, epoch: OtherEpoch)))!;
        Assert.Equal("READING", r["state"]!.GetValue<string>());
    }

    [Fact]
    public async Task Success_returns_a_reading_page_queues_work_and_notifies_once()
    {
        var e = new Env();
        var r = (JsonObject)(await e.Start(Request(refs: new[] { "uid-b", "uid-a", "uid-b" })))!;
        Assert.Equal("READING", r["state"]!.GetValue<string>());
        Assert.Empty(r["elements"]!.AsArray());
        Assert.Equal(new[] { 0L, 0, 0, 0 }, r["coverage"]!.AsObject().Select(p => p.Value!.GetValue<long>()).ToArray());
        Assert.NotNull(r["nextCursor"]);
        Assert.Equal(ActiveEpoch, r["epochStart"]!.GetValue<long>());
        Assert.Equal(ActiveEpoch, r["epochEnd"]!.GetValue<long>());
        Assert.Equal(1, e.Notifications);
        var work = e.Queue.TryTake(Conn);
        Assert.NotNull(work);
        Assert.Equal(ActiveKey, work.DocumentKey);
        Assert.Equal(ActiveEpoch, work.Epoch);
        Assert.Equal(Fields.Order(StringComparer.Ordinal), work.Fields);
        Assert.Equal(new[] { "uid-a", "uid-b" }, work.Scope["elementRefs"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.True(e.Snapshots.TryGet(Guid.Parse(r["snapshotId"]!.GetValue<string>()), out var view));
        Assert.Equal(work.WorkId, view.WorkId);
        AssertMatchesSchema(r);
    }

    [Fact]
    public async Task Replay_returns_same_snapshot_without_requeue_or_notify_even_with_reordered_arrays()
    {
        var e = new Env();
        var first = (JsonObject)(await e.Start(Request()))!;
        var again = (JsonObject)(await e.Start(Request(refs: new[] { "uid-a", "uid-b", "uid-a" }, fields: new[] { Fields[1], Fields[0] })))!;
        Assert.Equal(first["snapshotId"]!.GetValue<string>(), again["snapshotId"]!.GetValue<string>());
        Assert.Equal(1, e.Notifications);
        Assert.NotNull(e.Queue.TryTake(Conn));
        AssertMatchesSchema(again);
    }

    [Fact]
    public async Task Replay_returns_the_current_first_page_which_may_be_complete()
    {
        var e = new Env();
        var first = (JsonObject)(await e.Start(Request()))!;
        var work = e.Queue.TryTake(Conn)!;
        var el = new JsonObject { ["uniqueId"] = "u", ["documentKey"] = ActiveKey, ["linkInstancePath"] = new JsonArray(), ["parameters"] = new JsonArray() };
        var outcome = e.Snapshots.ApplyChunk(work.WorkId, SessionId, 0, new[] { (el, SnapshotStore.MeasureBytes(el)) },
            new SnapshotFinal(SnapshotState.Complete, ActiveEpoch, new SnapshotCoverage(1, 1, 0, 0)), w => e.Queue.Complete(w));
        Assert.Equal(ChunkOutcome.Continue, outcome);
        var replay = (JsonObject)(await e.Start(Request()))!;
        Assert.Equal(first["snapshotId"]!.GetValue<string>(), replay["snapshotId"]!.GetValue<string>());
        Assert.Equal("COMPLETE", replay["state"]!.GetValue<string>());
        Assert.Single(replay["elements"]!.AsArray());
        Assert.Null(replay["nextCursor"]);
        Assert.Equal(1, e.Notifications);
        Assert.Null(e.Queue.TryTake(Conn));
        AssertMatchesSchema(replay);
    }

    [Fact]
    public async Task Same_key_with_a_different_payload_conflicts_and_keys_are_per_project()
    {
        var e = new Env();
        await e.Start(Request());
        Assert.Equal("IDEMPOTENCY_CONFLICT", await e.Code(Request(fields: new[] { Fields[0] })));

        var other = Guid.Parse("55555555-5555-4555-8555-555555555555");
        e.Handshakes.Put(other, new StoredHandshake(new string('c', 64), "2.1"));
        e.Bindings.Replace(other, new[] { new ProjectBinding(BindingActive, "CLOUD", ActiveKey) });
        // Same key on another project is not a conflict (it is a new request; the session is busy here).
        Assert.Equal("REVIT_BUSY", await e.Code(Request(project: other, fields: new[] { Fields[0] })));
    }

    [Fact]
    public async Task Evicted_snapshot_or_key_runs_as_a_new_request()
    {
        var e = new Env();
        var first = (JsonObject)(await e.Start(Request(key: "k0")))!;
        for (var i = 1; i <= 64; i++)
        {
            e.Queue.Complete(e.Queue.TryTake(Conn)!.WorkId);
            await e.Start(Request(key: "k" + i));
        }
        e.Queue.Complete(e.Queue.TryTake(Conn)!.WorkId);
        // k0 is gone (65th key): the same key with a different payload is a new request, not a conflict.
        var fresh = (JsonObject)(await e.Start(Request(key: "k0", fields: new[] { Fields[0] })))!;
        Assert.NotEqual(first["snapshotId"]!.GetValue<string>(), fresh["snapshotId"]!.GetValue<string>());
    }

    [Fact]
    public async Task Concurrent_starts_on_one_session_give_one_success_and_one_busy()
    {
        var e = new Env();
        using var barrier = new Barrier(2);
        async Task<string> Go(string key)
        {
            barrier.SignalAndWait();
            try { await e.Start(Request(key: key)); return "OK"; }
            catch (ChannelErrorException c) { return c.Code; }
        }
        var results = await Task.WhenAll(Task.Run(() => Go("a")), Task.Run(() => Go("b")));
        Assert.Equal(new[] { "OK", "REVIT_BUSY" }, results.Order(StringComparer.Ordinal));
        Assert.Equal(1, e.Notifications);
    }

    [Fact]
    public void Desktop_registry_serves_and_advertises_start_snapshot()
    {
        var reg = Program.BuildDesktopRegistry(new FixedHash(), new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), new AdapterSessionRegistry(), TimeProvider.System);
        Assert.True(reg.TryGet(SnapshotMethods.StartName, out _));
        Assert.Contains(SnapshotMethods.StartName, HelloHandler.SupportedCapabilities);
        Assert.False(Program.BuildAddinRegistry(new AdapterSessionRegistry()).TryGet(SnapshotMethods.StartName, out _));
    }

    private sealed class FixedHash : IBuildHashProvider { public string BuildHash { get; } = Fixtures.ExpectedHash; }

    private static void AssertMatchesSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "snapshot-page.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }
}
