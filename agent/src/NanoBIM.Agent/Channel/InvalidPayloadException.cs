namespace NanoBIM.Agent.Channel;

/// <summary>Thrown by a method handler when its payload is invalid; the channel replies INVALID_REQUEST. Carries no message.</summary>
public sealed class InvalidPayloadException : Exception
{
    public InvalidPayloadException() : base("Invalid request") { }
}
