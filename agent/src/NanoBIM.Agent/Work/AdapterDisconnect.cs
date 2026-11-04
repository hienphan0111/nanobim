using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Work;

public static class AdapterDisconnect
{
    /// <summary>Connection closed: drop the notifier, fail the session's work, then remove the session.</summary>
    public static void Handle(string connectionId, AdapterSessionRegistry sessions, AdapterNotifier notifier, AdapterWorkQueue queue)
    {
        notifier.Remove(connectionId);
        try
        {
            if (sessions.TryGetSessionId(connectionId, out var sid)) queue.FailSession(sid);
        }
        finally
        {
            sessions.Remove(connectionId);
        }
    }
}
