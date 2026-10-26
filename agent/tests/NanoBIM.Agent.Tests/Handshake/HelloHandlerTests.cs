using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class HelloHandlerTests
{
    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class UnexpectedHash : IBuildHashProvider
    {
        public string BuildHash => throw new InvalidOperationException("Validation must run before reading the hash");
    }

    private sealed class FakePeer(bool result) : IPeerProcessCheck
    {
        public int Calls;
        public bool Matches(int claimedPid, ConnectionContext ctx) { Calls++; return result; }
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private static readonly ConnectionContext Ctx = new("c1", 1234);

    private static async Task<HelloOutcome> RunAsync(JsonObject payload, string hash = Fixtures.ExpectedHash, bool peer = true, FakePeer? fake = null) =>
        await new HelloHandler(new FixedHash(hash), fake ?? new FakePeer(peer),
            new FixedTime(new DateTimeOffset(2026, 10, 26, 1, 2, 3, 456, TimeSpan.Zero).AddTicks(7)))
            .HandleAsync(payload, Ctx, CancellationToken.None);

    [Fact]
    public async Task Invalid_payload_is_rejected_before_hash_and_peer_checks()
    {
        var peer = new FakePeer(false);
        var bad = Fixtures.HelloExample();
        bad["channelVersion"] = 2;
        var outcome = await new HelloHandler(new UnexpectedHash(), peer).HandleAsync(bad, Ctx, CancellationToken.None);
        Assert.Equal("HELLO_INVALID", outcome.ErrorCode);
        Assert.Equal(0, peer.Calls);
    }

    [Fact]
    public async Task Non_object_payload_is_invalid() =>
        Assert.Equal("HELLO_INVALID", (await new HelloHandler(new UnexpectedHash(), new FakePeer(true))
            .HandleAsync(new JsonArray(), Ctx, CancellationToken.None)).ErrorCode);

    [Fact]
    public async Task Build_hash_mismatch_is_rejected_before_peer_check()
    {
        var peer = new FakePeer(false);
        var outcome = await RunAsync(Fixtures.HelloExample(), hash: new string('d', 64), fake: peer);
        Assert.Equal("AGENT_BUILD_HASH_MISMATCH", outcome.ErrorCode);
        Assert.Equal(0, peer.Calls);
    }

    [Fact]
    public async Task Peer_mismatch_is_rejected()
    {
        var outcome = await RunAsync(Fixtures.HelloExample(), peer: false);
        Assert.Equal("PEER_MISMATCH", outcome.ErrorCode);
    }

    [Fact]
    public async Task Ack_has_exact_shape_and_echoes_nonce()
    {
        var hello = Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray("model.read", "agent.ping");
        var outcome = await RunAsync(hello);
        Assert.True(outcome.Accepted);
        var ack = outcome.Ack!;
        Assert.Equal(new[] { "bridgeVersion", "nonce", "agentBuildHash", "capabilities", "acceptedAt" }, ack.Select(p => p.Key));
        Assert.False(ack.ContainsKey("signature"));
        Assert.Equal(1, ack["bridgeVersion"]!.GetValue<int>());
        Assert.Equal(hello["nonce"]!.GetValue<string>(), ack["nonce"]!.GetValue<string>());
        Assert.Equal(Fixtures.ExpectedHash, ack["agentBuildHash"]!.GetValue<string>());
        Assert.Equal(new[] { "agent.ping" }, ack["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.Equal("2026-10-26T01:02:03.456Z", ack["acceptedAt"]!.GetValue<string>());
    }

    [Fact]
    public async Task Capabilities_are_the_intersection()
    {
        var hello = Fixtures.HelloExample();
        var outcome = await RunAsync(hello);
        Assert.Empty(outcome.Ack!["capabilities"]!.AsArray());
    }
}
