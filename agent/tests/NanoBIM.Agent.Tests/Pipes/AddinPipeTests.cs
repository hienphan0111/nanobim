using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Pipes;

public class AddinPipeTests
{
    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class FakePeer(bool result) : IPeerProcessCheck
    {
        public bool Matches(int claimedPid, ConnectionContext ctx) => result;
    }

    /// <summary>Registers the session through the real handler, then hangs so the hello deadline fires.</summary>
    private sealed class RegisterThenHang(IHelloHandler inner) : IHelloHandler
    {
        public async ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
        {
            await inner.HandleAsync(payload, ctx, ct);
            await Task.Delay(Timeout.Infinite, ct);
            return HelloOutcome.Reject("INTERNAL");
        }
    }

    private sealed class Rig : IAsyncDisposable
    {
        public string Name = PipeNames.AddinPipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
        public AdapterSessionRegistry Registry = new();
        public CancellationTokenSource Cts = new();
        public Task Run = Task.CompletedTask;

        public Rig(bool peer = true, TimeSpan? helloTimeout = null, bool hang = false)
        {
            var log = new JsonLineChannelLog(new StringWriter());
            var methods = new MethodRegistry();
            PingMethod.Register(methods);
            var options = new ChannelConnectionOptions { HelloTimeout = helloTimeout ?? TimeSpan.FromSeconds(30) };
            IHelloHandler hello = new AdapterHelloHandler(new FixedHash(Fixtures.ExpectedHash), new FakePeer(peer), Registry);
            if (hang) hello = new RegisterThenHang(hello);
            var conn = new ChannelConnection(hello, methods, log, options);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log,
                maxConnections: 8, onConnectionClosed: ctx => Registry.Remove(ctx.ConnectionId));
            Run = server.RunAsync(Name, Cts.Token);
        }

        public async Task<NamedPipeClientStream> ConnectAsync(CancellationToken ct)
        {
            var c = new NamedPipeClientStream(".", Name, PipeDirection.InOut, PipeOptions.Asynchronous);
            await c.ConnectAsync(ct);
            return c;
        }

        public async ValueTask DisposeAsync()
        {
            Cts.Cancel();
            try { await Run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            Cts.Dispose();
        }
    }

    private static JsonObject Hello(int n = 1, string? sessionId = null)
    {
        var h = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "examples", "addin-channel-hello.json")))!.AsObject();
        h["sessionId"] = sessionId ?? $"00000000-0000-4000-8000-{n:D12}";
        return h;
    }

    private static JsonObject Request(int id, string method, JsonNode? payload = null) =>
        new() { ["method"] = method, ["payload"] = payload ?? new JsonObject(), ["requestId"] = id };

    private static async Task<JsonObject> HelloAsync(Stream s, JsonNode hello, CancellationToken ct)
    {
        await FrameCodec.WriteAsync(s, Request(1, "channel.hello", hello), ct);
        return (await FrameCodec.ReadAsync(s, ct))!;
    }

    private static async Task WaitUntil(Func<bool> cond, int ms = 2000)
    {
        var until = DateTime.UtcNow.AddMilliseconds(ms);
        while (!cond())
        {
            if (DateTime.UtcNow > until) throw new TimeoutException("condition not reached");
            await Task.Delay(20);
        }
    }

    [Fact]
    public async Task Valid_hello_acks_ping_works_desktop_methods_are_not_found_and_close_removes_session()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await using var rig = new Rig();
        using var client = await rig.ConnectAsync(deadline.Token);
        var reply = await HelloAsync(client, Hello(), deadline.Token);
        Assert.Empty(reply["result"]!["capabilities"]!.AsArray());
        Assert.Equal(1, rig.Registry.Count);

        await FrameCodec.WriteAsync(client, Request(2, "agent.ping"), deadline.Token);
        Assert.Empty((await FrameCodec.ReadAsync(client, deadline.Token))!["result"]!.AsObject());
        await FrameCodec.WriteAsync(client, Request(3, "local.localContext"), deadline.Token);
        Assert.Equal("METHOD_NOT_FOUND", (await FrameCodec.ReadAsync(client, deadline.Token))!["error"]!["code"]!.GetValue<string>());

        client.Dispose();
        await WaitUntil(() => rig.Registry.Count == 0);
    }

    [Fact]
    public async Task Bad_payload_and_peer_mismatch_are_rejected_and_nothing_is_registered()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await using (var rig = new Rig())
        {
            using var client = await rig.ConnectAsync(deadline.Token);
            var bad = Hello();
            bad["extra"] = 1;
            var reply = await HelloAsync(client, bad, deadline.Token);
            Assert.Equal("HELLO_INVALID", reply["error"]!["code"]!.GetValue<string>());
            Assert.Null(await FrameCodec.ReadAsync(client, deadline.Token));
            Assert.Equal(0, rig.Registry.Count);
        }
        await using (var rig = new Rig(peer: false))
        {
            using var client = await rig.ConnectAsync(deadline.Token);
            var reply = await HelloAsync(client, Hello(), deadline.Token);
            Assert.Equal("PEER_MISMATCH", reply["error"]!["code"]!.GetValue<string>());
            Assert.Null(await FrameCodec.ReadAsync(client, deadline.Token));
            Assert.Equal(0, rig.Registry.Count);
        }
    }

    [Fact]
    public async Task Desktop_hello_on_the_addin_pipe_is_HELLO_INVALID()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await using var rig = new Rig();
        using var client = await rig.ConnectAsync(deadline.Token);
        var reply = await HelloAsync(client, Fixtures.HelloExample(), deadline.Token);
        Assert.Equal("HELLO_INVALID", reply["error"]!["code"]!.GetValue<string>());
        Assert.Equal(0, rig.Registry.Count);
    }

    [Fact]
    public async Task Duplicate_session_id_is_rejected_and_first_stays_registered()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await using var rig = new Rig();
        using var first = await rig.ConnectAsync(deadline.Token);
        Assert.NotNull((await HelloAsync(first, Hello(7), deadline.Token))["result"]);
        using var second = await rig.ConnectAsync(deadline.Token);
        var reply = await HelloAsync(second, Hello(7), deadline.Token);
        Assert.Equal("HELLO_INVALID", reply["error"]!["code"]!.GetValue<string>());
        Assert.Null(await FrameCodec.ReadAsync(second, deadline.Token));
        await Task.Delay(100);
        Assert.Equal(1, rig.Registry.Count);
        await FrameCodec.WriteAsync(first, Request(2, "agent.ping"), deadline.Token);
        Assert.NotNull((await FrameCodec.ReadAsync(first, deadline.Token))!["result"]);
    }

    [Fact]
    public async Task Hello_timeout_closes_connection()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await using var rig = new Rig(helloTimeout: TimeSpan.FromMilliseconds(300), hang: true);
        using var client = await rig.ConnectAsync(deadline.Token);
        await FrameCodec.WriteAsync(client, Request(1, "channel.hello", Hello()), deadline.Token);
        var reply = (await FrameCodec.ReadAsync(client, deadline.Token))!;
        Assert.Equal("DEADLINE_EXCEEDED", reply["error"]!["code"]!.GetValue<string>());
        await WaitUntil(() => rig.Registry.Count == 0);
    }

    [Fact]
    public async Task Eight_clients_are_served_and_a_ninth_waits_until_one_closes()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await using var rig = new Rig();
        var clients = new List<NamedPipeClientStream>();
        try
        {
            for (var i = 1; i <= 8; i++)
            {
                var c = await rig.ConnectAsync(deadline.Token);
                clients.Add(c);
                Assert.NotNull((await HelloAsync(c, Hello(i), deadline.Token))["result"]);
            }
            Assert.Equal(8, rig.Registry.Count);

            var ninth = await rig.ConnectAsync(deadline.Token);
            clients.Add(ninth);
            await FrameCodec.WriteAsync(ninth, Request(1, "channel.hello", Hello(9)), deadline.Token);
            var pending = FrameCodec.ReadAsync(ninth, deadline.Token).AsTask();
            await Task.Delay(500);
            Assert.False(pending.IsCompleted);
            Assert.Equal(8, rig.Registry.Count);

            clients[0].Dispose();
            var reply = await pending.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.NotNull(reply!["result"]);
        }
        finally { foreach (var c in clients) c.Dispose(); }
    }

    private sealed class ThrowingFactory : IPipeFactory
    {
        public NamedPipeServerStream Create(string pipeShortName, bool first) => throw new IOException("taken");
    }

    [Fact]
    public async Task Taken_addin_pipe_name_exits_3_with_empty_stdout_like_a_taken_desktop_name()
    {
        var sid = $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";
        var stdout = new StringWriter();
        var log = new JsonLineChannelLog(new StringWriter());
        var ready = new ReadySignal(stdout, new StringWriter(), PipeNames.PipePath(sid));
        var desktop = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(),
            new ChannelConnection(new HelloHandler(new FixedHash(Fixtures.ExpectedHash), new FakePeer(true)), new MethodRegistry(), log),
            log, onFirstInstance: ready.Signal);
        var addinListening = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var addin = new PipeServer(new ThrowingFactory(), new NullPeerProcessIdProvider(),
            new ChannelConnection(new AdapterHelloHandler(new FixedHash(Fixtures.ExpectedHash), new FakePeer(true), new AdapterSessionRegistry()), new MethodRegistry(), log),
            log, onFirstInstance: () => { addinListening.TrySetResult(); return true; });

        var exit = await AgentHost.RunAsync(new AgentHostOptions(), new FixedUserIdentity(sid), n => new NamedMutexSingletonLock(n),
            (name, token) => DualPipeRunner.RunAsync(name, PipeNames.AddinPipeShortName(sid), desktop.RunAsync, addin.RunAsync, addinListening.Task, token),
            new StringWriter(), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal(AgentHost.ExitAlreadyRunning, exit);
        Assert.Equal("", stdout.ToString());
    }

    [Fact]
    public async Task Dual_runner_starts_the_desktop_server_only_after_the_addin_pipe_listens()
    {
        var listening = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var desktopStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task Desktop(string _, CancellationToken t) { desktopStarted.TrySetResult(); return Task.Delay(Timeout.Infinite, t); }
        Task Addin(string _, CancellationToken t) => Task.Delay(Timeout.Infinite, t);
        using var cts = new CancellationTokenSource();
        var run = DualPipeRunner.RunAsync("d", "a", Desktop, Addin, listening.Task, cts.Token);

        await Task.Delay(200);
        Assert.False(desktopStarted.Task.IsCompleted);
        listening.SetResult();
        await desktopStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        cts.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Dual_runner_fails_the_whole_run_when_the_addin_server_fails_after_listening()
    {
        var listening = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var desktopStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var desktopStopped = new TaskCompletionSource();
        var desktop = async (string _, CancellationToken t) =>
        {
            desktopStarted.SetResult();
            try { await Task.Delay(Timeout.Infinite, t); }
            catch (OperationCanceledException) { desktopStopped.SetResult(); }
        };
        var addin = async (string _, CancellationToken __) =>
        {
            listening.SetResult();
            await desktopStarted.Task;
            throw new PipeNameInUseException();
        };
        await Assert.ThrowsAsync<PipeNameInUseException>(() => DualPipeRunner.RunAsync("d", "a", desktop, addin, listening.Task, CancellationToken.None));
        await desktopStopped.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Dual_runner_fails_when_the_desktop_server_fails_and_ends_cleanly_on_cancel()
    {
        var addinStopped = new TaskCompletionSource();
        var addin = async (string _, CancellationToken t) =>
        {
            try { await Task.Delay(Timeout.Infinite, t); }
            catch (OperationCanceledException) { addinStopped.SetResult(); }
        };
        var desktop = (string _, CancellationToken __) => Task.FromException(new PipeNameInUseException());
        await Assert.ThrowsAsync<PipeNameInUseException>(() => DualPipeRunner.RunAsync("d", "a", desktop, addin, Task.CompletedTask, CancellationToken.None));
        await addinStopped.Task.WaitAsync(TimeSpan.FromSeconds(5));

        using var cts = new CancellationTokenSource();
        Task Idle(string _, CancellationToken t) => Task.Delay(Timeout.Infinite, t);
        var run = DualPipeRunner.RunAsync("d", "a", Idle, Idle, Task.CompletedTask, cts.Token);
        cts.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
    }
}
