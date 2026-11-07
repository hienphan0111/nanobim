namespace NanoBIM.Agent.Channel;

/// <summary>Thrown by a method handler to reply with a specific error code; the channel determines retryability. Only allowlisted codes are accepted; the message is fixed and carries no payload data.</summary>
public sealed class ChannelErrorException : Exception
{
    private static readonly HashSet<string> Allowed = new(StringComparer.Ordinal)
    {
        "AGENT_BUILD_HASH_MISMATCH",
        "LOCAL_HANDSHAKE_REQUIRED",
        "DEVICE_NOT_ENROLLED",
        "SCOPE_UNSUPPORTED",
        "CONTEXT_MISMATCH",
        "SNAPSHOT_STALE",
        "REVIT_BUSY",
        "IDEMPOTENCY_CONFLICT",
        "NOT_FOUND",
        "CURSOR_INVALID",
        "CAPTURE_FAILED",
        "FOCUS_FAILED",
        "DEADLINE_EXCEEDED",
    };

    public string Code { get; }

    public ChannelErrorException(string code) : base("Channel error")
    {
        if (code is null || !Allowed.Contains(code)) throw new ArgumentException("Unsupported channel error code", nameof(code));
        Code = code;
    }
}
