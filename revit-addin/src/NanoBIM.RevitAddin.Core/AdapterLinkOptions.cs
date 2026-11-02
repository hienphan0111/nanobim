namespace NanoBIM.RevitAddin.Core;

public sealed record AdapterLinkOptions
{
    public TimeSpan PingInterval { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan ReplyTimeout { get; init; } = TimeSpan.FromSeconds(10);
    public TimeSpan InitialBackoff { get; init; } = TimeSpan.FromSeconds(1);
    public TimeSpan MaxBackoff { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>Returns a factor in [0.8, 1.2] applied to each backoff delay.</summary>
#if NET
    public Func<double> Jitter { get; init; } = static () => 0.8 + (Random.Shared.NextDouble() * 0.4);
#else
    public Func<double> Jitter { get; init; } = static () =>
    {
        lock (SharedRandom)
        {
            return 0.8 + (SharedRandom.NextDouble() * 0.4);
        }
    };

    private static readonly Random SharedRandom = new();
#endif
}

public enum AdapterLinkState
{
    Connecting,
    Connected,
    BackingOff,
    Stopped,
}
