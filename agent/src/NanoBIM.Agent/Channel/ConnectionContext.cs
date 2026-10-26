namespace NanoBIM.Agent.Channel;

/// <summary>Per-connection facts handed to handlers; the pipe server fills in the peer process id.</summary>
public sealed record ConnectionContext(string ConnectionId, int? PeerProcessId = null);
