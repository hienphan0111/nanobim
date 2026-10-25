using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;

namespace NanoBIM.Agent;

internal static class Program
{
    private const string Usage = "usage: NanoBIM.Agent --sid <SID>  (--sid is only accepted on non-Windows hosts)";

    private static async Task<int> Main(string[] args)
    {
        IUserIdentity identity;
        if (OperatingSystem.IsWindows())
        {
            if (args.Length > 0)
            {
                Console.Error.WriteLine("usage: NanoBIM.Agent  (no arguments on Windows)");
                return 2;
            }
            identity = new WindowsUserIdentity();
        }
        else
        {
            if (args.Length != 2 || args[0] != "--sid")
            {
                Console.Error.WriteLine(Usage);
                return 2;
            }
            try
            {
                PipeNames.SidHash(args[1]);
            }
            catch (ArgumentException)
            {
                Console.Error.WriteLine(Usage);
                return 2;
            }
            identity = new FixedUserIdentity(args[1]);
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        return await AgentHost.RunAsync(
            new AgentHostOptions(),
            identity,
            name => new NamedMutexSingletonLock(name),
            WaitForCancellation, // placeholder until the pipe server issue wires in
            Console.Error,
            cts.Token);
    }

    private static async Task WaitForCancellation(string pipeShortName, CancellationToken ct)
    {
        try
        {
            await Task.Delay(Timeout.Infinite, ct);
        }
        catch (OperationCanceledException)
        {
        }
    }
}
