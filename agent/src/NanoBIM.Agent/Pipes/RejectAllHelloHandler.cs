using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Pipes;

/// <summary>Placeholder until the hello issue lands: every hello is rejected.</summary>
public sealed class RejectAllHelloHandler : IHelloHandler
{
    public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct) =>
        new(HelloOutcome.Reject("HELLO_INVALID"));
}
