namespace NanoBIM.Agent.Logging;

/// <summary>Connection event sink. Implementations must not be handed client-supplied values beyond these.</summary>
public interface IChannelLog
{
    void ConnectionAccepted(string connectionId);
    void HelloOk(string connectionId);
    void HelloRejected(string connectionId, string code);

    /// <param name="method">Only passed when it matches the method pattern; otherwise null.</param>
    void RequestError(string connectionId, string? method, string code);

    /// <summary>A cancellation callback threw while cancelling a request; nothing else changes.</summary>
    void RequestCancelFailed(string connectionId, string? method);

    void ConnectionClosed(string connectionId, string reason);

    /// <summary>The pipe server could not create a replacement instance; open connections keep being served.</summary>
    void PipeInstanceFailed(string reason) { }

    /// <summary>Disconnecting a finished pipe instance for reuse failed.</summary>
    void PipeInstanceResetFailed(string reason) { }

    /// <summary>A stored capture no longer matched its recorded hash or size (or was unreadable) and was dropped. Prefixes only, never bytes.</summary>
    void CaptureIntegrityFailed(Guid viewpointId, string storedHashPrefix, string actualHashPrefix) { }
}
