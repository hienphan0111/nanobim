namespace NanoBIM.Agent.Channel;

/// <summary>Per-connection facts handed to handlers; the pipe server adds peer details later.</summary>
public sealed record ConnectionContext(string ConnectionId);
