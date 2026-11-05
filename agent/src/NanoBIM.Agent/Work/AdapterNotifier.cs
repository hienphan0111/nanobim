using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Work;

/// <summary>Pushes adapter.workAvailable on one add-in connection, via that connection's serialized writer.</summary>
public sealed class AdapterNotifier
{
    public const string NotificationType = "adapter.workAvailable";

    private readonly ConcurrentDictionary<Guid, (string ConnectionId, ConnectionContext Ctx)> _bySession = new();

    public void Register(ConnectionContext ctx, Guid sessionId)
    {
        ArgumentNullException.ThrowIfNull(ctx);
        _bySession[sessionId] = (ctx.ConnectionId, ctx);
    }

    public void Remove(string connectionId)
    {
        foreach (var (sid, e) in _bySession)
        {
            if (e.ConnectionId == connectionId) _bySession.TryRemove(new KeyValuePair<Guid, (string, ConnectionContext)>(sid, e));
        }
    }

    /// <summary>False when the session has no live connection (or its write queue is full); the add-in's poll recovers.</summary>
    public bool TryNotify(Guid sessionId)
    {
        if (!_bySession.TryGetValue(sessionId, out var e)) return false;
        var push = e.Ctx.TryPushFrame;
        if (push is null) return false;
        return push(new JsonObject
        {
            ["kind"] = "notification",
            ["type"] = NotificationType,
            ["payload"] = new JsonObject(),
        });
    }
}
