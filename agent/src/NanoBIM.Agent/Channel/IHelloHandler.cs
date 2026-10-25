using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Channel;

public sealed class HelloOutcome
{
    private HelloOutcome(JsonObject? ack, string? errorCode)
    {
        Ack = ack;
        ErrorCode = errorCode;
    }

    public JsonObject? Ack { get; }
    public string? ErrorCode { get; }
    public bool Accepted => Ack is not null;

    public static HelloOutcome Accept(JsonObject ack)
    {
        ArgumentNullException.ThrowIfNull(ack);
        return new HelloOutcome(ack, null);
    }

    public static HelloOutcome Reject(string errorCode)
    {
        ArgumentException.ThrowIfNullOrEmpty(errorCode);
        return new HelloOutcome(null, errorCode);
    }
}

public interface IHelloHandler
{
    ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct);
}
