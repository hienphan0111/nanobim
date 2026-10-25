using System.Collections.Concurrent;
using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Channel;

public sealed class MethodRegistry
{
    public static readonly TimeSpan DefaultDeadline = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan MaxDeadline = TimeSpan.FromSeconds(60);

    private readonly ConcurrentDictionary<string, Registration> _methods = new(StringComparer.Ordinal);

    public sealed record Registration(Func<JsonNode, CancellationToken, ValueTask<JsonNode>> Handler, TimeSpan Deadline);

    public void Register(string method, Func<JsonNode, CancellationToken, ValueTask<JsonNode>> handler, TimeSpan? deadline = null)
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
