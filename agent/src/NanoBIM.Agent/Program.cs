using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Pipes;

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

        IPipeFactory factory;
        IPeerProcessIdProvider peers;
        ISessionGuard guard;
        if (OperatingSystem.IsWindows())
        {
            factory = new WindowsPipeFactory(identity);
            peers = new WindowsPeerProcessIdProvider();
            guard = new WindowsSessionGuard();
        }
        else
        {
            factory = new DefaultPipeFactory();
            peers = new NullPeerProcessIdProvider();
            guard = new AlwaysAllowSessionGuard();
        }

        var log = new JsonLineChannelLog(Console.Error);
        var connection = new ChannelConnection(new RejectAllHelloHandler(), new MethodRegistry(), log);
        var server = new PipeServer(factory, peers, connection, log);

        return await AgentHost.RunAsync(
            new AgentHostOptions(),
            identity,
            name => new NamedMutexSingletonLock(name),
            server.RunAsync,
            Console.Error,
            cts.Token,
            guard);
    }
}
