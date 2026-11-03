using System.Collections.Concurrent;
using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Channel;

public sealed class MethodRegistry
{
    public static readonly TimeSpan DefaultDeadline = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan MaxDeadline = TimeSpan.FromSeconds(60);

    private readonly ConcurrentDictionary<string, Registration> _methods = new(StringComparer.Ordinal);

    public sealed record Registration(Func<JsonNode?, ConnectionContext, CancellationToken, ValueTask<JsonNode?>> Handler, TimeSpan Deadline);

    /// <summary>
    /// Registers a handler. A JSON <c>null</c> payload reaches the handler as <c>null</c>; a <c>null</c> result is
    /// sent as <c>"result": null</c>. Handlers MUST observe their <see cref="CancellationToken"/>: it is cancelled on
    /// deadline expiry and on connection close, and a draining handler keeps its in-flight slot and delays
    /// <c>ChannelConnection.RunAsync</c> returning until it actually completes.
    /// </summary>
    public void Register(string method, Func<JsonNode?, CancellationToken, ValueTask<JsonNode?>> handler, TimeSpan? deadline = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        Register(method, (payload, _, ct) => handler(payload, ct), deadline);
    }

    /// <summary>Like <see cref="Register(string, Func{JsonNode?, CancellationToken, ValueTask{JsonNode?}}, TimeSpan?)"/> but the handler also receives the connection's <see cref="ConnectionContext"/>.</summary>
    public void Register(string method, Func<JsonNode?, ConnectionContext, CancellationToken, ValueTask<JsonNode?>> handler, TimeSpan? deadline = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(method);
        ArgumentNullException.ThrowIfNull(handler);
        var effective = deadline ?? DefaultDeadline;
        if (effective <= TimeSpan.Zero || effective > MaxDeadline)
        {
            throw new ArgumentOutOfRangeException(nameof(deadline), effective, "deadline must be in (0, 60s]");
        }
        if (!_methods.TryAdd(method, new Registration(handler, effective)))
        {
            throw new InvalidOperationException($"method '{method}' is already registered");
        }
    }

    public bool TryGet(string method, out Registration registration)
    {
        var found = _methods.TryGetValue(method, out var r);
        registration = r!;
        return found;
    }
}
