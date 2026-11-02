using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class AdapterHelloHandlerTests
{
    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class FakePeer(bool result) : IPeerProcessCheck
    {
        public bool Matches(int claimedPid, ConnectionContext ctx) => result;
    }

    private static JsonObject Example() =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "examples", "addin-channel-hello.json")))!.AsObject();

    private static async Task<(HelloOutcome Outcome, AdapterSessionRegistry Reg)> RunAsync(JsonNode payload, bool peer = true, AdapterSessionRegistry? reg = null, string conn = "c1")
    {
        reg ??= new AdapterSessionRegistry();
        var o = await new AdapterHelloHandler(new FixedHash(Fixtures.ExpectedHash), new FakePeer(peer), reg)
            .HandleAsync(payload, new ConnectionContext(conn, 4321), CancellationToken.None);
        return (o, reg);
    }

    [Fact]
    public async Task Valid_hello_is_accepted_and_ack_matches_schema()
    {
        var (o, reg) = await RunAsync(Example());
        Assert.True(o.Accepted);
        var ack = o.Ack!;
        Assert.Empty(ack["capabilities"]!.AsArray());
        Assert.False(ack.ContainsKey("signature"));
        Assert.Equal(Example()["nonce"]!.GetValue<string>(), ack["nonce"]!.GetValue<string>());

        var schemas = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in new[] { "agent-channel-hello-ack.json", "common.json" })
        {
            options.SchemaRegistry.Register(new Uri(baseUri, name), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemas, name))));
        }
        var schema = (JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "agent-channel-hello-ack.json"));
        var v = schema.Evaluate(ack, options);
        Assert.True(v.IsValid, System.Text.Json.JsonSerializer.Serialize(v));

        Assert.True(reg.TryGetLatest(out var s));
        Assert.Equal(Guid.Parse("00000000-0000-4000-8000-000000000201"), s.SessionId);
        Assert.Equal(4321, s.ProcessId);
        Assert.Equal(2025, s.RevitMajor);
    }

    public static IEnumerable<object[]> Bad()
    {
        static object[] C(string name, Action<JsonObject> m) => new object[] { name, m };
        yield return C("missing key", o => o.Remove("nonce"));
        yield return C("extra key", o => o["x"] = 1);
        yield return C("uppercase hash", o => o["adapterBuildHash"] = new string('A', 64));
        yield return C("major 2019", o => o["revitMajor"] = 2019);
        yield return C("major string", o => o["revitMajor"] = "2025");
        yield return C("major float", o => o["revitMajor"] = JsonNode.Parse("2025.0"));
        yield return C("pid 0", o => o["processId"] = 0);
        yield return C("empty build", o => o["revitBuild"] = "");
        yield return C("uppercase uuid", o => o["sessionId"] = "00000000-0000-4000-8000-00000000020A");
        yield return C("non uuid", o => o["sessionId"] = "nope");
        yield return C("braced uuid", o => o["sessionId"] = "{00000000-0000-4000-8000-000000000201}");
        yield return C("channel 2", o => o["channelVersion"] = 2);
        yield return C("channel string", o => o["channelVersion"] = "1");
        yield return C("channel bool", o => o["channelVersion"] = true);
        yield return C("channel null", o => o["channelVersion"] = null);
        yield return C("contract 2.0", o => o["adapterContractVersion"] = "2.0");
        yield return C("nonce trailing newline", o => o["nonce"] = new string('c', 64) + "\n");
    }

    [Theory]
    [MemberData(nameof(Bad))]
    public async Task Malformed_hello_is_invalid_and_registry_stays_empty(string _, Action<JsonObject> mutate)
    {
        var p = Example();
        mutate(p);
        var (o, reg) = await RunAsync(p);
        Assert.Equal("HELLO_INVALID", o.ErrorCode);
        Assert.Equal(0, reg.Count);
    }

    [Fact]
    public async Task Non_object_payload_is_invalid()
    {
        var (o, reg) = await RunAsync(new JsonArray());
        Assert.Equal("HELLO_INVALID", o.ErrorCode);
        Assert.Equal(0, reg.Count);
    }

    [Fact]
    public async Task Peer_mismatch_leaves_registry_empty()
    {
        var (o, reg) = await RunAsync(Example(), peer: false);
        Assert.Equal("PEER_MISMATCH", o.ErrorCode);
        Assert.Equal(0, reg.Count);
    }

    [Fact]
    public async Task Duplicate_session_id_on_other_connection_is_invalid_and_first_kept()
    {
        var (first, reg) = await RunAsync(Example(), conn: "a");
        Assert.True(first.Accepted);
        var (second, _) = await RunAsync(Example(), reg: reg, conn: "b");
        Assert.Equal("HELLO_INVALID", second.ErrorCode);
        Assert.Equal(1, reg.Count);
    }

    [Fact]
    public async Task Full_registry_gives_hello_invalid_and_is_unchanged()
    {
        var reg = new AdapterSessionRegistry();
        for (var i = 1; i <= AdapterSessionRegistry.MaxSessions; i++)
        {
            Assert.True(reg.TryAdd("other" + i, new AdapterSession(new Guid(i, 0, 0, new byte[8]), i, 2025, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch)));
        }
        var (o, _) = await RunAsync(Example(), reg: reg);
        Assert.Equal("HELLO_INVALID", o.ErrorCode);
        Assert.Equal(AdapterSessionRegistry.MaxSessions, reg.Count);
    }
}
