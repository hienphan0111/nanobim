using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Handshake;

public sealed class HelloHandler : IHelloHandler
{
    public static readonly IReadOnlyList<string> SupportedCapabilities = new[] { "agent.ping", "agent.setDeviceCredential", "agent.clearDeviceCredential", "local.localHandshake", "local.localContext", "local.listOpenDocuments", "agent.setProjectBindings", "local.startSnapshot", "local.getSnapshotPage", "local.captureViewpoint", "local.focusViewpoint", "agent.readViewpointImage", "agent.focusTarget" };

    private readonly IBuildHashProvider _buildHash;
    private readonly IPeerProcessCheck _peer;
    private readonly TimeProvider _time;

    public HelloHandler(IBuildHashProvider buildHash, IPeerProcessCheck peer, TimeProvider? time = null)
    {
        _buildHash = buildHash ?? throw new ArgumentNullException(nameof(buildHash));
        _peer = peer ?? throw new ArgumentNullException(nameof(peer));
        _time = time ?? TimeProvider.System;
    }

    public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
    {
        JsonElement element;
        try
        {
            element = JsonSerializer.SerializeToElement(payload);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return Reject("HELLO_INVALID");
        }

        if (!HelloValidator.TryValidate(element, out var hello) || hello is null) return Reject("HELLO_INVALID");

        var own = _buildHash.BuildHash;
        if (!string.Equals(hello.ExpectedAgentBuildHash, own, StringComparison.Ordinal)) return Reject("AGENT_BUILD_HASH_MISMATCH");
        if (!_peer.Matches(hello.ClientProcessId, ctx)) return Reject("PEER_MISMATCH");

        var capabilities = new JsonArray();
        foreach (var cap in SupportedCapabilities)
        {
            if (hello.RequestedCapabilities.Contains(cap)) capabilities.Add(JsonValue.Create(cap));
        }

        var ack = new JsonObject
        {
            ["bridgeVersion"] = 1,
            ["nonce"] = hello.Nonce,
            ["agentBuildHash"] = own,
            ["capabilities"] = capabilities,
            ["acceptedAt"] = _time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        };
        return new(HelloOutcome.Accept(ack));
    }

    private static ValueTask<HelloOutcome> Reject(string code) => new(HelloOutcome.Reject(code));
}
