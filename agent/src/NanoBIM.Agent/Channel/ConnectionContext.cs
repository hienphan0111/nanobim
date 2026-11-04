using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Channel;

/// <summary>Per-connection facts handed to handlers; the pipe server fills in the peer process id.</summary>
public sealed record ConnectionContext(string ConnectionId, int? PeerProcessId = null)
{
    /// <summary>
    /// Set by <see cref="ChannelConnection"/> while it runs: queues a frame (e.g. a notification) on the
    /// connection's single serialized writer without blocking. False when the connection is closed or its write queue is full.
    /// </summary>
    public Func<JsonObject, bool>? TryPushFrame { get; set; }
}
