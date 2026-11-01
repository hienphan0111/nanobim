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
            LocalContextMethods.Register(registry, hash, h.Credentials, new LocalHandshakeStore(), new FixedTime(Now));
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
        var schema = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "schemas", "context-result.json")))!.AsObject();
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
        yield return new object[] { "hash trailing newline", With("workerBuildHash", AgentHash[..63] + "\n") };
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

    [Fact]
    public void Source_contains_shortcut_comment()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var f = Path.Combine(dir.FullName, "src", "NanoBIM.Agent", "Methods", "LocalContextMethods.cs");
            if (!File.Exists(f)) continue;
            Assert.Contains("// shortcut: no Revit add-in yet, always NO_REVIT; replace when the add-in pipe lands.", File.ReadAllText(f));
            return;
        }
        Assert.Fail("source not found");
    }
}
