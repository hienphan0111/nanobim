namespace NanoBIM.Agent.Channel;

public enum CloseKind
{
    ClientEof,
    FrameError,
    HelloRejected,
    ProtocolViolation,
    Cancelled,
    IoError,
}

/// <summary>Why a connection ended; renders as <c>ClientEof</c> or <c>Kind:CODE</c>.</summary>
public readonly record struct CloseReason(CloseKind Kind, string? Code = null)
{
    public static CloseReason ClientEof { get; } = new(CloseKind.ClientEof);
    public static CloseReason Cancelled { get; } = new(CloseKind.Cancelled);
    public static CloseReason IoError { get; } = new(CloseKind.IoError);
    public static CloseReason FrameError(FrameErrorCode code) => new(CloseKind.FrameError, code.ToString());
    public static CloseReason HelloRejected(string code) => new(CloseKind.HelloRejected, code);
    public static CloseReason ProtocolViolation(string code) => new(CloseKind.ProtocolViolation, code);

    public override string ToString() => Code is null ? Kind.ToString() : $"{Kind}:{Code}";
}
