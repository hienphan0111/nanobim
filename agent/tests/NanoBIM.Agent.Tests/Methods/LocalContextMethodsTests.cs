using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Handshake;
using Json.Schema;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class LocalContextMethodsTests
{
    private static readonly string AgentHash = new('b', 64);
    private static readonly string AdapterHash = new('c', 64);
    private const string Project = "11111111-1111-4111-8111-111111111111";
    private const string Nonce = "NONCE-SENTINEL-0123456789";
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    private static readonly DateTimeOffset Now = new(2026, 11, 1, 10, 30, 15, 123, TimeSpan.Zero);

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private sealed class SyncWriter : StringWriter
    {
        private readonly object _gate = new();
        public override void WriteLine(string? value) { lock (_gate) base.WriteLine(value); }
        public override void Write(string? value) { lock (_gate) base.Write(value); }
        public override string ToString() { lock (_gate) return base.ToString(); }
    }

    private sealed class Harness : IAsyncDisposable
    {
        public DeviceCredentialStore Credentials { get; } = new();
        public AdapterSessionRegistry Sessions { get; } = new();
        public ProjectBindingStore Bindings { get; } = new();
        public SyncWriter LogText { get; } = new();
        public NamedPipeClientStream Client { get; private set; } = null!;
        private readonly CancellationTokenSource _cts = new();
        private Task _run = Task.CompletedTask;
        private long _id = 1;

        public static async Task<Harness> StartAsync(CancellationToken ct, bool enroll = true)
        {
            var h = new Harness();
            if (enroll) h.Credentials.Set(new DeviceCredentialStore.Credential(Guid.Parse(DeviceId), "TOKEN-SENTINEL", "2026-11-25T00:00:00Z"));
            var name = PipeNames.PipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
            var log = new JsonLineChannelLog(h.LogText);
            var registry = new MethodRegistry();
            var hash = new FixedHash(AgentHash);
            DeviceCredentialMethods.Register(registry, h.Credentials);
            LocalContextMethods.Register(registry, hash, h.Credentials, new LocalHandshakeStore(), h.Bindings, h.Sessions, new FixedTime(Now));
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(),
                new ChannelConnection(new HelloHandler(new FixedHash(Fixtures.ExpectedHash), new SkippedPeerProcessCheck()), registry, log), log);
            h._run = server.RunAsync(name, h._cts.Token);
            h.Client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
            await h.Client.ConnectAsync(ct);
            return h;
        }

        public async Task<JsonObject> CallAsync(string method, JsonNode? payload, CancellationToken ct)
        {
            var request = new JsonObject { ["method"] = method, ["payload"] = payload, ["requestId"] = _id++ };
            await FrameCodec.WriteAsync(Client, request, ct);
            return (await FrameCodec.ReadAsync(Client, ct))!;
        }

        public async Task HelloAsync(CancellationToken ct, params string[] caps)
        {
            var hello = Fixtures.HelloExample();
            hello["requestedCapabilities"] = new JsonArray(caps.Select(c => (JsonNode)JsonValue.Create(c)!).ToArray());
            var r = await CallAsync("channel.hello", hello, ct);
            Assert.True(r["ok"]!.GetValue<bool>(), r.ToJsonString());
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            _cts.Cancel();
            try { await _run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _cts.Dispose();
        }
    }

    private static CancellationTokenSource Deadline() => new(TimeSpan.FromSeconds(20));

    private static async Task<Harness> StartAsync(CancellationToken ct, bool enroll = true)
    {
        var h = await Harness.StartAsync(ct, enroll);
        await h.HelloAsync(ct, LocalContextMethods.HandshakeName, LocalContextMethods.ContextName, DeviceCredentialMethods.ClearName);
        return h;
    }

    private static JsonObject HandshakePayload(string project = Project, string? expected = null, string version = "1.0") => new()
    {
        ["workerBuildHash"] = AgentHash,
        ["expectedAdapterBuildHash"] = expected ?? AdapterHash,
        ["adapterContractVersion"] = version,
        ["nonce"] = Nonce,
        ["projectId"] = project,
    };

    private static JsonObject ContextPayload(string project = Project) => new() { ["projectId"] = project };

    private static string Code(JsonObject reply)
    {
        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["error"]!["code"]!.GetValue<string>();
    }

    private static JsonObject Ok(JsonObject reply)
    {
        Assert.True(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["result"]!.AsObject();
    }

    private static void AssertMatchesSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "context-result.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
        var schema = JsonNode.Parse(File.ReadAllText(Path.Combine(schemasDir, "context-result.json")))!.AsObject();
        var props = schema["properties"]!.AsObject();
        var keys = result.Select(p => p.Key).OrderBy(k => k, StringComparer.Ordinal).ToArray();
        Assert.Equal(props.Select(p => p.Key).OrderBy(k => k, StringComparer.Ordinal), keys);
        Assert.Equal(schema["required"]!.AsArray().Select(n => n!.GetValue<string>()).OrderBy(k => k, StringComparer.Ordinal), keys);
        Assert.False(schema["additionalProperties"]!.GetValue<bool>());
        foreach (var (name, node) in result)
        {
            var def = props[name]!.AsObject();
            var types = def["type"] is JsonArray a ? a.Select(t => t!.GetValue<string>()).ToArray() : new[] { def["type"]!.GetValue<string>() };
            Assert.Contains(JsonType(node), types.Select(t => t == "integer" ? "number" : t));
            if (node is null) continue;
            if (def["enum"] is JsonArray en) Assert.Contains(node.GetValue<string>(), en.Select(e => e!.GetValue<string>()));
            if (def["pattern"] is JsonValue pat) Assert.Matches(pat.GetValue<string>(), node.GetValue<string>());
        }
    }

    private static string JsonType(JsonNode? n) => n switch
    {
        null => "null",
        JsonArray => "array",
        JsonObject => "object",
        JsonValue v when v.TryGetValue<string>(out _) => "string",
        JsonValue v when v.TryGetValue<bool>(out _) => "boolean",
        _ => "number",
    };

    [Fact]
    public async Task Valid_handshake_returns_schema_conformant_no_revit_result()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var result = Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token));
        AssertMatchesSchema(result);
        Assert.Equal("2026-11-01T10:30:15.123Z", result["checkedAt"]!.GetValue<string>());
        Assert.Equal(DeviceId, result["deviceId"]!.GetValue<string>());
        Assert.Equal("NO_REVIT", result["state"]!.GetValue<string>());
        Assert.Null(result["adapterBuildHash"]);
        Assert.Null(result["processId"]);
        Assert.Empty(result["contexts"]!.AsArray());
        Assert.Empty(result["capabilities"]!.AsArray());
        Assert.Equal(AgentHash, result["workerBuildHash"]!.GetValue<string>());
        Assert.DoesNotContain(Nonce, h.LogText.ToString());
        Assert.DoesNotContain("TOKEN-SENTINEL", result.ToJsonString());
    }

    [Fact]
    public async Task Hash_mismatch_fails_and_stores_nothing()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var p = HandshakePayload();
        p["workerBuildHash"] = new string('d', 64);
        Assert.Equal("AGENT_BUILD_HASH_MISMATCH", Code(await h.CallAsync(LocalContextMethods.HandshakeName, p, d.Token)));
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token)));
    }

    [Fact]
    public async Task Context_requires_handshake_then_returns_stored_values_and_overwrite_wins()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token)));
        Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token));
        var ctx = Ok(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token));
        AssertMatchesSchema(ctx);
        Assert.Equal(AdapterHash, ctx["expectedAdapterBuildHash"]!.GetValue<string>());
        Assert.Equal("1.0", ctx["adapterContractVersion"]!.GetValue<string>());
        Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(expected: new string('e', 64), version: "2.0"), d.Token));
        ctx = Ok(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token));
        Assert.Equal(new string('e', 64), ctx["expectedAdapterBuildHash"]!.GetValue<string>());
        Assert.Equal("2.0", ctx["adapterContractVersion"]!.GetValue<string>());
    }

    [Fact]
    public async Task Not_enrolled_fails_both_methods_including_after_clear()
    {
        using var d = Deadline();
        await using (var h = await StartAsync(d.Token, enroll: false))
        {
            Assert.Equal("DEVICE_NOT_ENROLLED", Code(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token)));
        }
        await using (var h = await StartAsync(d.Token))
        {
            Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token));
            Ok(await h.CallAsync(DeviceCredentialMethods.ClearName, new JsonObject(), d.Token));
            Assert.Equal("DEVICE_NOT_ENROLLED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token)));
            Assert.Equal("DEVICE_NOT_ENROLLED", Code(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token)));
        }
    }

    public static IEnumerable<object[]> InvalidHandshakes()
    {
        static JsonObject With(string key, JsonNode? value) { var p = HandshakePayload(); p[key] = value; return p; }
        static JsonObject Without(string key) { var p = HandshakePayload(); p.Remove(key); return p; }
        var extra = HandshakePayload(); extra["extra"] = "x";
        yield return new object[] { "extra key", extra };
        yield return new object[] { "missing key", Without("nonce") };
        yield return new object[] { "15-code-point nonce", With("nonce", new string('a', 14) + "\U0001F512") };
        yield return new object[] { "uppercase uuid", With("projectId", "AAAAAAAA-1111-4111-8111-111111111111") };
        yield return new object[] { "braced uuid", With("projectId", "{" + Project + "}") };
        yield return new object[] { "hash trailing newline", With("workerBuildHash", AgentHash + "\n") };
        yield return new object[] { "expected hash trailing newline", With("expectedAdapterBuildHash", AdapterHash + "\n") };
        yield return new object[] { "uppercase hex", With("expectedAdapterBuildHash", new string('A', 64)) };
        yield return new object[] { "non-string", With("adapterContractVersion", 1) };
        yield return new object[] { "null value", With("nonce", null) };
        yield return new object[] { "array payload", new JsonArray() };
        yield return new object[] { "null payload", null! };
    }

    [Theory]
    [MemberData(nameof(InvalidHandshakes))]
    public async Task Invalid_handshake_is_INVALID_REQUEST(string _, JsonNode? payload)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.Equal("INVALID_REQUEST", Code(await h.CallAsync(LocalContextMethods.HandshakeName, payload, d.Token)));
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("{\"projectId\":\"11111111-1111-4111-8111-111111111111\",\"x\":1}")]
    [InlineData("{\"projectId\":\"AAAAAAAA-1111-4111-8111-111111111111\"}")]
    [InlineData("{\"projectId\":\"{11111111-1111-4111-8111-111111111111}\"}")]
    [InlineData("{\"projectId\":1}")]
    [InlineData("{\"projectId\":null}")]
    [InlineData("[]")]
    [InlineData("null")]
    public async Task Invalid_context_is_INVALID_REQUEST(string json)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.Equal("INVALID_REQUEST", Code(await h.CallAsync(LocalContextMethods.ContextName, JsonNode.Parse(json), d.Token)));
    }

    [Fact]
    public async Task Sixty_five_projects_evict_the_first()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var ids = Enumerable.Range(1, 65).Select(i => $"{i:x8}-1111-4111-8111-111111111111").ToArray();
        foreach (var id in ids) Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(id), d.Token));
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(ids[0]), d.Token)));
        Ok(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(ids[64]), d.Token));
    }

    [Fact]
    public async Task Errors_never_log_the_nonce()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token, enroll: false);
        var p = HandshakePayload();
        p["extra"] = 1;
        await h.CallAsync(LocalContextMethods.HandshakeName, p, d.Token);
        await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token);
        Assert.DoesNotContain(Nonce, h.LogText.ToString());
    }

    [Theory]
    [InlineData("local.localHandshake")]
    [InlineData("local.localContext")]
    public async Task Hello_ack_includes_capability_only_when_requested(string cap)
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        var hello = Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray(cap);
        var ack = Ok(await h.CallAsync("channel.hello", hello, d.Token));
        Assert.Equal(new[] { cap }, ack["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()));
        await using var h2 = await Harness.StartAsync(d.Token);
        hello = Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray("agent.ping");
        ack = Ok(await h2.CallAsync("channel.hello", hello, d.Token));
        Assert.DoesNotContain(cap, ack["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()));
    }

    private static AdapterSession Session(int major, string hash, int pid) =>
        new(Guid.NewGuid(), pid, major, "25.0.0.1", hash, "1.0", Now);

    private static readonly string OtherHash = new('f', 64);

    public static IEnumerable<object[]> Methods() => new[]
    {
        new object[] { LocalContextMethods.HandshakeName },
        new object[] { LocalContextMethods.ContextName },
    };

    private static async Task<JsonObject> QueryAsync(Harness h, string method, CancellationToken ct)
    {
        if (method == LocalContextMethods.HandshakeName)
            return Ok(await h.CallAsync(method, HandshakePayload(), ct));
        Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), ct));
        return Ok(await h.CallAsync(method, ContextPayload(), ct));
    }

    private static void AssertState(JsonObject r, string state, string? hash, int? pid)
    {
        AssertMatchesSchema(r);
        Assert.Equal(state, r["state"]!.GetValue<string>());
        Assert.Equal(hash, r["adapterBuildHash"]?.GetValue<string>());
        Assert.Equal(pid, r["processId"]?.GetValue<int>());
        Assert.Empty(r["contexts"]!.AsArray());
        Assert.Empty(r["capabilities"]!.AsArray());
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task No_session_is_NO_REVIT(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        AssertState(await QueryAsync(h, method, d.Token), "NO_REVIT", null, null);
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Unsupported_major_wins_over_matching_hash(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2023, AdapterHash, 77)));
        AssertState(await QueryAsync(h, method, d.Token), "UNSUPPORTED", AdapterHash, 77);
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Unsupported_major_wins_over_hash_mismatch(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2023, OtherHash, 77)));
        AssertState(await QueryAsync(h, method, d.Token), "UNSUPPORTED", OtherHash, 77);
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Hash_mismatch_is_RESTART_REVIT_REQUIRED(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, OtherHash, 55)));
        AssertState(await QueryAsync(h, method, d.Token), "RESTART_REVIT_REQUIRED", OtherHash, 55);
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Matching_2025_session_is_READY(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
        AssertState(await QueryAsync(h, method, d.Token), "READY", AdapterHash, 55);
    }

    public static IEnumerable<object[]> MethodsByYear(int[] years) =>
        years.SelectMany(y => new[] { LocalContextMethods.HandshakeName, LocalContextMethods.ContextName }, (y, m) => new object[] { m, y });

    public static IEnumerable<object[]> SupportedYears => MethodsByYear(new[] { 2022, 2024, 2025, 2026, 2027 });
    public static IEnumerable<object[]> UnsupportedYears => MethodsByYear(new[] { 2023, 2028 });

    [Theory]
    [MemberData(nameof(SupportedYears))]
    public async Task Matching_supported_session_is_READY(string method, int year)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(year, AdapterHash, 55)));
        AssertState(await QueryAsync(h, method, d.Token), "READY", AdapterHash, 55);
    }

    [Theory]
    [MemberData(nameof(UnsupportedYears))]
    public async Task Unsupported_year_is_UNSUPPORTED_even_with_hash_mismatch(string method, int year)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(year, AdapterHash, 55)));
        AssertState(await QueryAsync(h, method, d.Token), "UNSUPPORTED", AdapterHash, 55);
        Assert.True(h.Sessions.TryAdd("c2", Session(year, OtherHash, 56)));
        AssertState(await QueryAsync(h, method, d.Token), "UNSUPPORTED", OtherHash, 56);
    }

    [Fact]
    public void SupportedRevitMajors_is_exactly_the_shipped_lanes() =>
        Assert.True(LocalContextMethods.SupportedRevitMajors.SetEquals(new[] { 2022, 2024, 2025, 2026, 2027 }));

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Latest_session_wins_and_removal_falls_back(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("a", Session(2025, AdapterHash, 11)));
        Assert.True(h.Sessions.TryAdd("b", Session(2025, OtherHash, 22)));
        AssertState(await QueryAsync(h, method, d.Token), "RESTART_REVIT_REQUIRED", OtherHash, 22);
        h.Sessions.Remove("b");
        AssertState(await QueryAsync(h, method, d.Token), "READY", AdapterHash, 11);
    }

    [Fact]
    public async Task F68_errors_are_unchanged_with_a_session()
    {
        using var d = Deadline();
        await using (var h = await StartAsync(d.Token))
        {
            Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
            var p = HandshakePayload();
            p["workerBuildHash"] = new string('d', 64);
            Assert.Equal("AGENT_BUILD_HASH_MISMATCH", Code(await h.CallAsync(LocalContextMethods.HandshakeName, p, d.Token)));
            Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token)));
            Assert.Equal("INVALID_REQUEST", Code(await h.CallAsync(LocalContextMethods.HandshakeName, new JsonArray(), d.Token)));
            Assert.Equal("INVALID_REQUEST", Code(await h.CallAsync(LocalContextMethods.ContextName, new JsonArray(), d.Token)));
            Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token));
            Ok(await h.CallAsync(DeviceCredentialMethods.ClearName, new JsonObject(), d.Token));
            Assert.Equal("DEVICE_NOT_ENROLLED", Code(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token)));
        }
        await using (var h = await StartAsync(d.Token, enroll: false))
        {
            Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
            Assert.Equal("DEVICE_NOT_ENROLLED", Code(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token)));
        }
    }

    private static readonly Guid B1 = Guid.Parse("aaaaaaaa-0000-4000-8000-000000000001");
    private static readonly Guid B2 = Guid.Parse("aaaaaaaa-0000-4000-8000-000000000002");

    private static void Bind(Harness h, string project, params (Guid Id, string Kind, string Key)[] b) =>
        h.Bindings.Replace(Guid.Parse(project), b.Select(x => new ProjectBinding(x.Id, x.Kind, x.Key)).ToArray());

    private static JsonArray Contexts(JsonObject r)
    {
        AssertMatchesSchema(r);
        return r["contexts"]!.AsArray();
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Ready_session_with_matching_document_yields_one_context(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var s = Session(2025, AdapterHash, 55);
        Assert.True(h.Sessions.TryAdd("c1", s));
        Assert.True(h.Sessions.TryReplaceDocuments("c1", new[]
        {
            new OpenDocument("K1", "STANDALONE", "Name", 7, true),
            new OpenDocument("K2", "STANDALONE", "Other", 1, false),
        }));
        Bind(h, Project, (B1, "STANDALONE", "K1"));
        var c = Contexts(await QueryAsync(h, method, d.Token));
        var ctx = Assert.Single(c)!.AsObject();
        Assert.Equal(5, ctx.Count);
        Assert.Equal(B1.ToString("D"), ctx["bindingId"]!.GetValue<string>());
        Assert.Equal(s.SessionId.ToString("D"), ctx["sessionId"]!.GetValue<string>());
        Assert.Equal("K1", ctx["documentKey"]!.GetValue<string>());
        Assert.Equal(7, ctx["epoch"]!.GetValue<long>());
        Assert.Equal("25.0.0.1", ctx["revitBuild"]!.GetValue<string>());
    }

    [Fact]
    public async Task Session_only_and_different_kind_never_match()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
        Assert.True(h.Sessions.TryReplaceDocuments("c1", new[]
        {
            new OpenDocument("K1", "SESSION_ONLY", "A", 1, true),
            new OpenDocument("K2", "STANDALONE", "B", 1, false),
        }));
        Bind(h, Project, (B1, "SESSION_ONLY", "K1"), (B2, "CLOUD", "K2"));
        Assert.Empty(Contexts(await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token)));
    }

    [Fact]
    public async Task Mismatched_or_unsupported_sessions_contribute_nothing_but_state_follows_latest()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var docs = new[] { new OpenDocument("K1", "STANDALONE", "A", 1, true) };
        Assert.True(h.Sessions.TryAdd("a", Session(2025, AdapterHash, 11)));
        Assert.True(h.Sessions.TryAdd("b", Session(2025, OtherHash, 22)));
        Assert.True(h.Sessions.TryAdd("c", Session(2023, AdapterHash, 33)));
        foreach (var c in new[] { "a", "b", "c" }) h.Sessions.TryReplaceDocuments(c, docs);
        Bind(h, Project, (B1, "STANDALONE", "K1"));
        var r = await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token);
        Assert.Equal("UNSUPPORTED", r["state"]!.GetValue<string>());
        var ctx = Assert.Single(Contexts(r))!.AsObject();
        Assert.Equal(h.Sessions.Snapshot()[0].Session.SessionId.ToString("D"), ctx["sessionId"]!.GetValue<string>());
    }

    [Fact]
    public async Task Sessions_keep_connection_order_and_documents_sort_ordinally()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        var s1 = Session(2025, AdapterHash, 11);
        var s2 = Session(2025, AdapterHash, 22);
        Assert.True(h.Sessions.TryAdd("z", s1));
        Assert.True(h.Sessions.TryAdd("a", s2));
        var docs = new[]
        {
            new OpenDocument("b", "STANDALONE", "", 1, false),
            new OpenDocument("B", "STANDALONE", "", 2, false),
            new OpenDocument("a", "STANDALONE", "", 3, false),
        };
        h.Sessions.TryReplaceDocuments("z", docs);
        h.Sessions.TryReplaceDocuments("a", docs);
        Bind(h, Project, (B1, "STANDALONE", "a"), (B2, "STANDALONE", "b"), (Guid.NewGuid(), "STANDALONE", "B"));
        var c = Contexts(await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token));
        Assert.Equal(
            new[] { s1.SessionId, s1.SessionId, s1.SessionId, s2.SessionId, s2.SessionId, s2.SessionId }.Select(g => g.ToString("D")),
            c.Select(n => n!["sessionId"]!.GetValue<string>()));
        Assert.Equal(new[] { "B", "a", "b", "B", "a", "b" }, c.Select(n => n!["documentKey"]!.GetValue<string>()));
    }

    [Fact]
    public async Task No_bindings_or_other_project_bindings_give_empty_contexts()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
        h.Sessions.TryReplaceDocuments("c1", new[] { new OpenDocument("K1", "STANDALONE", "A", 1, true) });
        Assert.Empty(Contexts(await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token)));
        Bind(h, "22222222-2222-4222-8222-222222222222", (B1, "STANDALONE", "K1"));
        Assert.Empty(Contexts(await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token)));
    }

    [Theory]
    [MemberData(nameof(Methods))]
    public async Task Replacing_bindings_with_an_empty_list_removes_existing_contexts(string method)
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
        Assert.True(h.Sessions.TryReplaceDocuments("c1", new[]
        {
            new OpenDocument("K1", "STANDALONE", "A", 7, true),
        }));
        Bind(h, Project, (B1, "STANDALONE", "K1"));
        Assert.Single(Contexts(await QueryAsync(h, method, d.Token)));

        Bind(h, Project);

        var payload = method == LocalContextMethods.HandshakeName ? HandshakePayload() : ContextPayload();
        var result = Ok(await h.CallAsync(method, payload, d.Token));
        Assert.Empty(Contexts(result));
        Assert.Equal("READY", result["state"]!.GetValue<string>());
    }

    [Fact]
    public async Task LocalContext_uses_the_hash_stored_by_the_handshake()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        Assert.True(h.Sessions.TryAdd("c1", Session(2025, AdapterHash, 55)));
        h.Sessions.TryReplaceDocuments("c1", new[] { new OpenDocument("K1", "STANDALONE", "A", 1, true) });
        Bind(h, Project, (B1, "STANDALONE", "K1"));
        Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(expected: OtherHash), d.Token));
        Assert.Empty(Contexts(Ok(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token))));
        Ok(await h.CallAsync(LocalContextMethods.HandshakeName, HandshakePayload(), d.Token));
        Assert.Single(Contexts(Ok(await h.CallAsync(LocalContextMethods.ContextName, ContextPayload(), d.Token))));
    }

    [Fact]
    public async Task Same_document_in_two_sessions_returns_both_contexts()
    {
        using var d = Deadline();
        await using var h = await StartAsync(d.Token);
        foreach (var c in new[] { "a", "b" })
        {
            Assert.True(h.Sessions.TryAdd(c, Session(2025, AdapterHash, 1)));
            h.Sessions.TryReplaceDocuments(c, new[] { new OpenDocument("K1", "STANDALONE", "A", 1, true) });
        }
        Bind(h, Project, (B1, "STANDALONE", "K1"));
        var c2 = Contexts(await QueryAsync(h, LocalContextMethods.HandshakeName, d.Token));
        Assert.Equal(2, c2.Count);
        Assert.NotEqual(c2[0]!["sessionId"]!.GetValue<string>(), c2[1]!["sessionId"]!.GetValue<string>());
    }

    [Fact]
    public void Source_contains_shortcut_comments()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var f = Path.Combine(dir.FullName, "src", "NanoBIM.Agent", "Methods", "LocalContextMethods.cs");
            if (!File.Exists(f)) continue;
            var text = File.ReadAllText(f);
            Assert.Contains("// shortcut: most recently connected session wins; multi-session selection comes with listModels/bindModel.", text);
            Assert.DoesNotContain("only the Revit 2025 lane", text);
            Assert.DoesNotContain("SupportedRevitMajor =", text);
            return;
        }
        Assert.Fail("source not found");
    }
}
