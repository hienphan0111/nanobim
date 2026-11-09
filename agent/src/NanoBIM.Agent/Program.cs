using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Work;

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

        var stdinTask = StdinWatcher.WatchAsync(Console.OpenStandardInput(), () =>
        {
            try { cts.Cancel(); } catch (ObjectDisposedException) { }
        });

        var buildHash = new ProcessPathBuildHashProvider();
        try
        {
            buildHash.Resolve();
        }
        catch (BuildHashUnavailableException ex)
        {
            Console.Error.WriteLine($"mach-bim-agent: cannot compute build hash: {ex.Message}");
            return AgentHost.ExitBuildHash;
        }

        IPipeFactory factory;
        IPeerProcessCheck peerCheck;
        IPeerProcessIdProvider peers;
        ISessionGuard guard;
        if (OperatingSystem.IsWindows())
        {
            factory = new WindowsPipeFactory(identity);
            peers = new WindowsPeerProcessIdProvider();
            peerCheck = new WindowsPeerProcessCheck();
            guard = new WindowsSessionGuard();
        }
        else
        {
            factory = new DefaultPipeFactory();
            peers = new NullPeerProcessIdProvider();
            peerCheck = new SkippedPeerProcessCheck();
            guard = new AlwaysAllowSessionGuard();
        }

        var log = new JsonLineChannelLog(Console.Error);
        var adapterSessions = new AdapterSessionRegistry();
        var workQueue = new AdapterWorkQueue();
        var notifier = new AdapterNotifier();
        var snapshots = new SnapshotStore(TimeProvider.System);
        // Captures never survive an agent restart: drop leftovers from a previous run.
        var captures = new CaptureStore(CaptureStore.DefaultRoot(), TimeProvider.System);
        captures.PurgeAll();
        var workWaiters = new WorkWaiters();
        var registry = BuildDesktopRegistry(buildHash, new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), adapterSessions, TimeProvider.System,
            workQueue, notifier, snapshots, captures, workWaiters, log);
        var connection = new ChannelConnection(new HelloHandler(buildHash, peerCheck), registry, log);
        var stdout = new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false)) { NewLine = "\n" };
        var ready = new ReadySignal(stdout, Console.Error, PipeNames.PipePath(identity.GetUserSid()));
        var server = new PipeServer(factory, peers, connection, log, onFirstInstance: ready.Signal);

        workQueue.OnWorkFailed += snapshots.OnWorkFailed;
        var addinRegistry = BuildAddinRegistry(adapterSessions, workQueue, snapshots, workWaiters);
        var addinConnection = new ChannelConnection(new AdapterHelloHandler(buildHash, peerCheck, adapterSessions, notifier: notifier), addinRegistry, log);
        var addinListening = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var addinServer = new PipeServer(factory, peers, addinConnection, log,
            onFirstInstance: () => { addinListening.TrySetResult(); return true; },
            maxConnections: AdapterSessionRegistry.MaxSessions,
            onConnectionClosed: ctx => AdapterDisconnect.Handle(ctx.ConnectionId, adapterSessions, notifier, workQueue, workWaiters));
        var addinName = PipeNames.AddinPipeShortName(identity.GetUserSid());

        return await AgentHost.RunAsync(
            new AgentHostOptions(),
            identity,
            name => new NamedMutexSingletonLock(name),
            (name, token) => DualPipeRunner.RunAsync(name, addinName, server.RunAsync, addinServer.RunAsync, addinListening.Task, token),
            Console.Error,
            cts.Token,
            guard);
    }

    /// <summary>Methods served on the desktop pipe. Adapter-only methods (adapter.documents) are never registered here.</summary>
    internal static MethodRegistry BuildDesktopRegistry(
        IBuildHashProvider buildHash,
        DeviceCredentialStore credentials,
        LocalHandshakeStore handshakes,
        ProjectBindingStore bindings,
        AdapterSessionRegistry adapterSessions,
        TimeProvider time,
        AdapterWorkQueue? workQueue = null,
        AdapterNotifier? notifier = null,
        SnapshotStore? snapshots = null,
        CaptureStore? captures = null,
        WorkWaiters? workWaiters = null,
        IChannelLog? log = null)
    {
        var registry = new MethodRegistry();
        PingMethod.Register(registry);
        DeviceCredentialMethods.Register(registry, credentials);
        ProjectBindingsMethods.Register(registry, bindings);
        LocalContextMethods.Register(registry, buildHash, credentials, handshakes, bindings, adapterSessions, time, workQueue ??= new AdapterWorkQueue());
        OpenDocumentsMethods.Register(registry, credentials, adapterSessions);
        SnapshotMethods.Register(registry, credentials, handshakes, bindings, adapterSessions,
            workQueue, notifier ??= new AdapterNotifier(), snapshots ?? new SnapshotStore(time),
            new IdempotencyKeyStore(), new HmacSnapshotCursorCodec());
        // Snapshot, capture and focus share one queue and notifier: a session holds at most one item of any kind.
        CaptureMethods.Register(registry, credentials, handshakes, bindings, adapterSessions, workQueue, notifier,
            captures ??= new CaptureStore(CaptureStore.DefaultRoot(), time), workWaiters ??= new WorkWaiters(), new IdempotencyKeyStore(), time);
        var focusResults = new FocusResultCache();
        FocusMethods.Register(registry, credentials, handshakes, bindings, adapterSessions, workQueue, notifier, captures, workWaiters, focusResults);
        FocusTargetMethod.Register(registry, credentials, handshakes, bindings, adapterSessions, workQueue, notifier, workWaiters, focusResults);
        // agent.readViewpointImage is pipe-only: main forwards it, it is not a local.* operation.
        ViewpointImageMethods.Register(registry, credentials, handshakes, captures, log);
        return registry;
    }

    /// <summary>Methods served on the add-in pipe.</summary>
    internal static MethodRegistry BuildAddinRegistry(AdapterSessionRegistry adapterSessions, AdapterWorkQueue? workQueue = null, SnapshotStore? snapshots = null, WorkWaiters? workWaiters = null)
    {
        var registry = new MethodRegistry();
        PingMethod.Register(registry);
        AdapterDocumentsMethod.Register(registry, adapterSessions);
        var queue = workQueue ?? new AdapterWorkQueue();
        AdapterTakeWorkMethod.Register(registry, adapterSessions, queue);
        AdapterSnapshotChunkMethod.Register(registry, adapterSessions, queue, snapshots ?? new SnapshotStore(TimeProvider.System));
        var waiters = workWaiters ?? new WorkWaiters();
        AdapterCaptureResultMethod.Register(registry, adapterSessions, queue, waiters);
        AdapterFocusResultMethod.Register(registry, adapterSessions, queue, waiters);
        return registry;
    }
}
