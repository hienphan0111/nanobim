namespace NanoBIM.Agent.Logging;

/// <summary>Connection event sink. Implementations must not be handed client-supplied values beyond these.</summary>
public interface IChannelLog
{
    void ConnectionAccepted(string connectionId);
    void HelloOk(string connectionId);
    void HelloRejected(string connectionId, string code);

    /// <param name="method">Only passed when it matches the method pattern; otherwise null.</param>
    void RequestError(string connectionId, string? method, string code);

    void ConnectionClosed(string connectionId, string reason);
}
