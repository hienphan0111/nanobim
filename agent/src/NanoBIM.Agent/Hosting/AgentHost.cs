using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Pipes;

namespace NanoBIM.Agent.Hosting;

public sealed record AgentHostOptions;

public static class AgentHost
{
    public const int ExitAlreadyRunning = 3;
    public const int ExitSessionZero = 4;
    public const int ExitBuildHash = 5;

    /// <param name="lockFactory">Creates the singleton lock from the mutex name.</param>
    /// <param name="serve">Receives the pipe short name; runs until cancelled.</param>
    public static async Task<int> RunAsync(
        AgentHostOptions options,
        IUserIdentity identity,
        Func<string, ISingletonLock> lockFactory,
        Func<string, CancellationToken, Task> serve,
        TextWriter stderr,
        CancellationToken ct,
        ISessionGuard? sessionGuard = null)
    {
        if (sessionGuard is not null && !sessionGuard.IsAllowed())
        {
            await stderr.WriteLineAsync("mach-bim-agent: refusing to run in Windows session 0");
            return ExitSessionZero;
        }
        var sid = identity.GetUserSid();
        var pipeShortName = PipeNames.PipeShortName(sid);
        using var singleton = lockFactory(PipeNames.MutexName(sid));
        if (!singleton.TryAcquire())
        {
            await stderr.WriteLineAsync("mach-bim-agent: another instance is already running for this user");
            return ExitAlreadyRunning;
        }
        try
        {
            await serve(pipeShortName, ct);
        }
        catch (PipeNameInUseException)
        {
            await stderr.WriteLineAsync("mach-bim-agent: another instance is already running for this user");
            return ExitAlreadyRunning;
        }
        return 0;
    }
}
