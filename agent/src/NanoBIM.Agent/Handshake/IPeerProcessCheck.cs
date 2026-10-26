using System.Runtime.Versioning;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Handshake;

public interface IPeerProcessCheck
{
    bool Matches(int claimedPid, ConnectionContext ctx);
}

/// <summary>Compares the claimed PID with the pipe's client PID; an unknown PID is a mismatch (fail closed).</summary>
public sealed class WindowsPeerProcessCheck : IPeerProcessCheck
{
    public bool Matches(int claimedPid, ConnectionContext ctx) => ctx.PeerProcessId is { } actual && actual == claimedPid;
}

/// <summary>Non-Windows hosts have no peer PID; the check is skipped.</summary>
public sealed class SkippedPeerProcessCheck : IPeerProcessCheck
{
    public bool Matches(int claimedPid, ConnectionContext ctx) => true;
}
