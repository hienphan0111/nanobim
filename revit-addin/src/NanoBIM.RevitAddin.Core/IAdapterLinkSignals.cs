namespace NanoBIM.RevitAddin.Core;

/// <summary>Link-level signals a feature may react to, besides <see cref="IAdapterRequestChannel.HelloOk"/>.</summary>
public interface IAdapterLinkSignals
{
    /// <summary>Every notification frame, with its type. Notifications are never replies.</summary>
    event Action<string> NotificationReceived;

    /// <summary>After each answered ping.</summary>
    event Action PingTick;

    /// <summary>When a session that had said hello ends.</summary>
    event Action SessionEnded;
}
