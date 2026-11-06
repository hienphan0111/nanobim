using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Work;

public static class AdapterDisconnect
{
    /// <summary>Connection closed: drop the notifier, fail the connection's work, then remove the session.</summary>
    public static void Handle(string connectionId, AdapterSessionRegistry sessions, AdapterNotifier notifier, AdapterWorkQueue queue, CaptureWaiters? captures = null)
    {
        notifier.Remove(connectionId);
        try
        {
            queue.FailConnection(connectionId);
        }
        finally
        {
            try { captures?.FailConnection(connectionId); }
            finally { sessions.Remove(connectionId); }
        }
    }
}
