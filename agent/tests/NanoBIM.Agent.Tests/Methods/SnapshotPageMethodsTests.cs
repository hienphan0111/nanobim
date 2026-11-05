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

public class SnapshotPageMethodsTests
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid SessionId = Guid.Parse("22222222-2222-4222-8222-222222222222");
    private static readonly Guid Binding = Guid.Parse("33333333-3333-4333-8333-333333333333");
    private const string Conn = "conn-1", Doc = "doc-active", Build = "20250101_1515(x64)";
    private const long Epoch = 5;
    private static readonly string[] Fields = { "builtin:ALL_MODEL_MARK" };

    private sealed class FakeClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class Env
    {
        public readonly DeviceCredentialStore Credentials = new();
        public readonly LocalHandshakeStore Handshakes = new();
        public readonly AdapterSessionRegistry Sessions = new();
        public readonly AdapterWorkQueue Queue = new();
        public readonly FakeClock Clock = new();
        public readonly SnapshotStore Snapshots;
        public readonly MethodRegistry Registry = new();
        private readonly HmacSnapshotCursorCodec _codec = new();
        public Guid SnapshotId;
        public Guid WorkId = Guid.NewGuid();
        private long _seq;

        public Env(bool handshake = true, bool enroll = true)
        {
            Snapshots = new SnapshotStore(Clock);
            var bindings = new ProjectBindingStore();
            if (handshake) Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) Credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            bindings.Replace(Project, new[] { new ProjectBinding(Binding, "CLOUD", Doc) });
            Sessions.TryAdd(Conn, new AdapterSession(SessionId, 1, 2025, Build, new string('c', 64), "2.1", DateTimeOffset.UnixEpoch));
            SetEpoch(Epoch);
            var notifier = new AdapterNotifier();
            SnapshotMethods.Register(Registry, Credentials, Handshakes, bindings, Sessions, Queue, notifier, Snapshots, new IdempotencyKeyStore(), _codec);
            LocalContextMethods.Register(Registry, new FixedHash(), Credentials, Handshakes, bindings, Sessions, Clock, Queue);
            SnapshotId = Guid.NewGuid();
            Snapshots.Create(SnapshotId, Project, $"{Binding:D}|{SessionId:D}|{Epoch}|{Doc}", new string('a', 64), Epoch, WorkId, SessionId);
        }

        private sealed class FixedHash : IBuildHashProvider { public string BuildHash { get; } = Fixtures.ExpectedHash; }

        public void SetEpoch(long epoch) => Sessions.TryReplaceDocuments(Conn, new[] { new OpenDocument(Doc, "CLOUD", "A", epoch, true) });
        public void CloseDocs() => Sessions.TryReplaceDocuments(Conn, Array.Empty<OpenDocument>());
        public string Cursor(long offset, Guid? id = null) => _codec.Encode(offset, id ?? SnapshotId);

        public void Chunk(int count, int pad = 0, bool final = false)
        {
            var els = Enumerable.Range(0, count).Select(i =>
            {
                var el = new JsonObject
                {
                    ["uniqueId"] = Guid.NewGuid().ToString("N"), ["documentKey"] = Doc, ["linkInstancePath"] = new JsonArray(),
                    ["parameters"] = new JsonArray(new JsonObject { ["parameterIdentity"] = "builtin:WIDTH", ["value"] = new string('x', pad) }),
                };
                return (el, SnapshotStore.MeasureBytes(el));
            }).ToArray();
            var read = Snapshots.TryGet(SnapshotId, out var v) ? v.Elements.Count + count : count;
            SnapshotFinal? f = final ? new SnapshotFinal(SnapshotState.Complete, Epoch, new SnapshotCoverage(read, read, 0, 0)) : null;
            Assert.Equal(ChunkOutcome.Continue, Snapshots.ApplyChunk(WorkId, SessionId, _seq++, els, f, w => Queue.Complete(w)));
        }

        public async Task<JsonObject> Page(string? cursor = null, Guid? project = null, Guid? snapshot = null)
        {
            var q = new JsonObject();
            if (cursor is not null) q["cursor"] = cursor;
            return (JsonObject)(await Call(SnapshotMethods.PageName, new JsonObject
            {
                ["path"] = new JsonObject { ["projectId"] = (project ?? Project).ToString("D"), ["snapshotId"] = (snapshot ?? SnapshotId).ToString("D") },
                ["query"] = q,
            }))!;
        }

        public async Task<JsonNode?> Call(string method, JsonNode payload)
        {
            Assert.True(Registry.TryGet(method, out var r));
            return await r.Handler(payload, new ConnectionContext("desktop"), CancellationToken.None);
        }

        public async Task<string> Code(Func<Task> act)
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(act);
            return e switch { ChannelErrorException c => c.Code, InvalidPayloadException => "INVALID_REQUEST", _ => throw e };
        }

        public Task<string> PageCode(string? cursor = null, Guid? project = null, Guid? snapshot = null) => Code(() => Page(cursor, project, snapshot));
    }

    private static int Count(JsonObject p) => p["elements"]!.AsArray().Count;

    private static void AssertSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "snapshot-page.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }

    [Fact]
    public async Task Omitted_query_returns_first_page()
    {
        var e = new Env();
        e.Chunk(1, final: true);
        var page = (JsonObject)(await e.Call(SnapshotMethods.PageName, new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = Project.ToString("D"), ["snapshotId"] = e.SnapshotId.ToString("D") },
        }))!;
        Assert.Equal(1, Count(page));
        Assert.Null(page["nextCursor"]);
        AssertSchema(page);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("{\"cursor\":null}")]
    [InlineData("{\"cursor\":1}")]
    [InlineData("{\"other\":\"x\"}")]
    public async Task Supplied_query_must_have_the_contract_shape(string queryJson)
    {
        var e = new Env(handshake: false, enroll: false);
        var payload = new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = Project.ToString("D"), ["snapshotId"] = e.SnapshotId.ToString("D") },
            ["query"] = JsonNode.Parse(queryJson),
        };
        Assert.Equal("INVALID_REQUEST", await e.Code(() => e.Call(SnapshotMethods.PageName, payload)));
    }

    [Theory]
    [InlineData("    ")]
    [InlineData("\t\t\t\t")]
    [InlineData("\r\n\r\n")]
    public async Task Whitespace_in_cursor_signature_is_invalid(string whitespace)
    {
        var e = new Env();
        var cursor = e.Cursor(0);
        Assert.Equal("CURSOR_INVALID", await e.PageCode(cursor.Insert(cursor.LastIndexOf('.') + 1, whitespace)));
    }

    [Fact]
    public async Task Pages_hold_200_200_50_and_last_cursor_is_null()
    {
        var e = new Env();
        e.Chunk(450, final: true);
        var p1 = await e.Page();
        Assert.Equal(200, Count(p1));
        var p2 = await e.Page(p1["nextCursor"]!.GetValue<string>());
        Assert.Equal(200, Count(p2));
        var p3 = await e.Page(p2["nextCursor"]!.GetValue<string>());
        Assert.Equal(50, Count(p3));
        Assert.Null(p3["nextCursor"]);
        Assert.Equal("COMPLETE", p3["state"]!.GetValue<string>());
        foreach (var p in new[] { p1, p2, p3 }) AssertSchema(p);
    }

    [Fact]
    public async Task Large_elements_page_at_most_two()
    {
        var e = new Env();
        e.Chunk(5, pad: 200 * 1024, final: true);
        var p = await e.Page();
        Assert.Equal(2, Count(p));
        Assert.NotNull(p["nextCursor"]);
    }

    [Fact]
    public async Task Invalid_cursors_are_rejected()
    {
        var e = new Env();
        e.Chunk(3, final: true);
        var good = e.Cursor(1);
        var parts = good.Split('.');
        var flipped = parts[2][0] == 'A' ? 'B' : 'A';
        Assert.Equal("CURSOR_INVALID", await e.PageCode($"{parts[0]}.{parts[1]}.{flipped}{parts[2][1..]}"));
        Assert.Equal("CURSOR_INVALID", await e.PageCode(e.Cursor(1, Guid.NewGuid())));
        Assert.Equal("CURSOR_INVALID", await e.PageCode("garbage"));
        Assert.Equal("CURSOR_INVALID", await e.PageCode("v1.!!!.???"));
        Assert.Equal("CURSOR_INVALID", await e.PageCode(e.Cursor(4)));
        Assert.Equal(0, Count(await e.Page(e.Cursor(3))));
    }

    [Fact]
    public async Task Reading_tail_returns_new_elements_then_null_after_final()
    {
        var e = new Env();
        var p1 = await e.Page();
        Assert.Equal(0, Count(p1));
        Assert.Equal("READING", p1["state"]!.GetValue<string>());
        var cursor = p1["nextCursor"]!.GetValue<string>();
        AssertSchema(p1);
        e.Chunk(2);
        var p2 = await e.Page(cursor);
        Assert.Equal(2, Count(p2));
        var c2 = p2["nextCursor"]!.GetValue<string>();
        e.Chunk(1, final: true);
        var p3 = await e.Page(c2);
        Assert.Equal(1, Count(p3));
        Assert.Null(p3["nextCursor"]);
    }

    [Fact]
    public async Task Epoch_change_or_closed_document_or_gone_session_is_stale_even_when_complete()
    {
        var e = new Env();
        e.Chunk(3, final: true);
        var cursor = (await e.Page())["nextCursor"];
        Assert.Null(cursor);
        e.SetEpoch(Epoch + 1);
        Assert.Equal("SNAPSHOT_STALE", await e.PageCode());
        e.SetEpoch(Epoch);
        Assert.Equal(3, Count(await e.Page()));
        e.CloseDocs();
        Assert.Equal("SNAPSHOT_STALE", await e.PageCode());
        e.SetEpoch(Epoch);
        e.Sessions.Remove(Conn);
        Assert.Equal("SNAPSHOT_STALE", await e.PageCode());
    }

    [Fact]
    public async Task Not_found_for_expired_other_project_and_unknown()
    {
        var e = new Env();
        e.Chunk(1, final: true);
        var other = Guid.NewGuid();
        e.Handshakes.Put(other, new StoredHandshake(new string('c', 64), "2.1"));
        Assert.Equal("NOT_FOUND", await e.PageCode(project: other));
        Assert.Equal("NOT_FOUND", await e.PageCode(snapshot: Guid.NewGuid()));
        e.Clock.Now += TimeSpan.FromMinutes(15);
        Assert.Equal("NOT_FOUND", await e.PageCode());
    }

    [Fact]
    public async Task Strict_payload_then_handshake_then_enrolment()
    {
        var e = new Env(handshake: false, enroll: false);
        Assert.Equal("INVALID_REQUEST", await e.Code(() => e.Call(SnapshotMethods.PageName, new JsonObject())));
        var extra = new JsonObject
        {
            ["path"] = new JsonObject { ["projectId"] = Project.ToString("D"), ["snapshotId"] = e.SnapshotId.ToString("D") },
            ["query"] = new JsonObject { ["other"] = "x" },
        };
        Assert.Equal("INVALID_REQUEST", await e.Code(() => e.Call(SnapshotMethods.PageName, extra)));
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await e.PageCode());
        e.Handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
        Assert.Equal("DEVICE_NOT_ENROLLED", await e.PageCode());
    }

    [Fact]
    public async Task LocalContext_reports_busy_while_session_has_work()
    {
        var e = new Env();
        var payload = new JsonObject { ["projectId"] = Project.ToString("D") };
        Assert.Equal("READY", ((JsonObject)(await e.Call(LocalContextMethods.ContextName, payload))!)["state"]!.GetValue<string>());
        Assert.True(e.Queue.TryEnqueue(Conn, new AdapterWorkItem(e.WorkId, Doc, Epoch, new JsonObject(), Fields)));
        var busy = (JsonObject)(await e.Call(LocalContextMethods.ContextName, payload))!;
        Assert.Equal("BUSY", busy["state"]!.GetValue<string>());
        Assert.NotNull(e.Queue.TryTake(Conn));
        Assert.Equal("BUSY", ((JsonObject)(await e.Call(LocalContextMethods.ContextName, payload))!)["state"]!.GetValue<string>());
        e.Chunk(1, final: true);
        var ready = (JsonObject)(await e.Call(LocalContextMethods.ContextName, payload))!;
        Assert.Equal("READY", ready["state"]!.GetValue<string>());
        Assert.Equal(busy["contexts"]!.ToJsonString(), ready["contexts"]!.ToJsonString());
        Assert.Single(ready["contexts"]!.AsArray());
    }

    [Fact]
    public void Capability_is_advertised_and_registered_on_desktop_only()
    {
        Assert.Contains(SnapshotMethods.PageName, HelloHandler.SupportedCapabilities);
        var reg = Program.BuildDesktopRegistry(new FixedHashP(), new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), new AdapterSessionRegistry(), TimeProvider.System);
        Assert.True(reg.TryGet(SnapshotMethods.PageName, out _));
        Assert.False(Program.BuildAddinRegistry(new AdapterSessionRegistry()).TryGet(SnapshotMethods.PageName, out _));
    }

    private sealed class FixedHashP : IBuildHashProvider { public string BuildHash { get; } = Fixtures.ExpectedHash; }
}
