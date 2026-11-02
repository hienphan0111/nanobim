using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Support;
using Xunit;

namespace NanoBIM.Agent.Tests.Pipes;

public class PipeServerTests
{
    private static string RandomSid() => $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";

    private sealed class AcceptHello : IHelloHandler
    {
        public int? LastPeer;
        public string? LastId;

        public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
        {
            LastPeer = ctx.PeerProcessId;
            LastId = ctx.ConnectionId;
            return new(HelloOutcome.Accept(new JsonObject { ["ok"] = "fake" }));
        }
    }

    private sealed class StuckHello : IHelloHandler
    {
        public string? LastId;

        public async ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
        {
            LastId = ctx.ConnectionId;
            await Task.Delay(Timeout.Infinite, ct);
            return HelloOutcome.Accept(new JsonObject());
        }
    }

    private sealed class CountingFactory : IPipeFactory
    {
        public int Calls;

        public NamedPipeServerStream Create(string pipeShortName, bool first)
        {
            Interlocked.Increment(ref Calls);
            return new DefaultPipeFactory().Create(pipeShortName, first);
        }
    }

    // Records real Dispose calls; open = created - disposed.
    private sealed class RecordingFactory : IPipeFactory
    {
        private readonly object _gate = new();
        private readonly List<NamedPipeServerStream> _created = new();
        private readonly Dictionary<NamedPipeServerStream, int> _disposed = new();
        public int MinOpenBeforeCreate = int.MaxValue;
        public volatile int FailNext;
        public volatile bool FailAfterFirst;
        public int Created => _created.Count;
        public int Disposed { get { lock (_gate) return _disposed.Values.Sum(); } }

        /// <summary>Dispose-call count per created instance (0 when never disposed).</summary>
        public int[] DisposeCounts() { lock (_gate) return _created.Select(p => _disposed.GetValueOrDefault(p)).ToArray(); }

        public int OpenNow()
        {
            lock (_gate) return _created.Count(p => !_disposed.ContainsKey(p));
        }

        public void Dispose(NamedPipeServerStream s)
        {
            lock (_gate) _disposed[s] = _disposed.GetValueOrDefault(s) + 1;
            s.Dispose();
        }

        public NamedPipeServerStream Create(string pipeShortName, bool first)
        {
            lock (_gate)
            {
                if (!first) MinOpenBeforeCreate = Math.Min(MinOpenBeforeCreate, _created.Count(p => !_disposed.ContainsKey(p)));
                if (!first && FailAfterFirst) throw new UnauthorizedAccessException("denied");
                if (FailNext > 0 && !first) { FailNext--; throw new UnauthorizedAccessException("denied"); }
                var pipe = new DefaultPipeFactory().Create(pipeShortName, first);
                _created.Add(pipe);
                return pipe;
            }
        }
    }

    /// <summary>StringWriter whose reads (ToString) are serialized with writes: tests poll it while the server logs.</summary>
    private sealed class SyncStringWriter : StringWriter
    {
        private readonly object _gate = new();
        public override void WriteLine(string? value) { lock (_gate) base.WriteLine(value); }
        public override void Write(string? value) { lock (_gate) base.Write(value); }
        public override void Flush() { lock (_gate) base.Flush(); }
        public override string ToString() { lock (_gate) return base.ToString(); }
    }

    private sealed class Harness : IAsyncDisposable
    {
        private readonly CancellationTokenSource _cts = new();
        public CancellationTokenSource Deadline { get; } = new(TimeSpan.FromSeconds(20));
        public string Name { get; } = PipeNames.PipeShortName(RandomSid());
        public Task Run { get; }
        public SyncStringWriter LogText { get; } = new();

        public Harness(IPipeFactory? factory = null, Action<NamedPipeServerStream>? disconnect = null,
            int maxConnections = PipeServer.MaxConnections, Action<ConnectionContext>? onClosed = null,
            ChannelConnectionOptions? options = null, IHelloHandler? hello = null)
        {
            var dispose = (factory as RecordingFactory) is { } rf ? (Action<NamedPipeServerStream>)rf.Dispose : null;
            var log = new JsonLineChannelLog(LogText);
            var conn = new ChannelConnection(hello ?? new AcceptHello(), new MethodRegistry(), log, options);
            var server = new PipeServer(factory ?? new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log,
                TimeSpan.FromMilliseconds(20), disconnect, dispose, null, maxConnections, onClosed);
            Run = server.RunAsync(Name, _cts.Token);
        }

        public void Cancel() => _cts.Cancel();

        public async Task<NamedPipeClientStream> ConnectAsync()
        {
            var client = new NamedPipeClientStream(".", Name, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(Deadline.Token);
            return client;
        }

        public async Task AssertHelloWorksAsync()
        {
            await using var client = await ConnectAsync();
            await FrameCodec.WriteAsync(client, Hello(), Deadline.Token);
            var reply = await FrameCodec.ReadAsync(client, Deadline.Token);
            Assert.True(reply!["ok"]!.GetValue<bool>());
        }

        private bool _disposed;

        public async ValueTask DisposeAsync()
        {
            if (_disposed) return;
            _disposed = true;
            _cts.Cancel();
            try { await Run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _cts.Dispose();
            Deadline.Dispose();
        }
    }

    private static JsonObject Hello() => new()
    {
        ["requestId"] = 1,
        ["method"] = "channel.hello",
        ["payload"] = new JsonObject { ["nonce"] = "n" },
    };

    [Fact]
    public async Task Client_gets_hello_reply()
    {
        await using var h = new Harness();
        await h.AssertHelloWorksAsync();
    }

    [Fact]
    public async Task Immediate_disconnect_does_not_stop_the_loop()
    {
        await using var h = new Harness();
        (await h.ConnectAsync()).Dispose();
        await h.AssertHelloWorksAsync();
    }

    [Fact]
    public async Task Oversize_header_does_not_stop_the_loop()
    {
        await using var h = new Harness();
        await using (var bad = await h.ConnectAsync())
        {
            await bad.WriteAsync(BitConverter.GetBytes((uint)FrameCodec.MaxFrameBytes + 1), h.Deadline.Token);
            await bad.FlushAsync(h.Deadline.Token);
        }
        await h.AssertHelloWorksAsync();
    }

    [Fact]
    public async Task Half_frame_then_disconnect_does_not_stop_the_loop()
    {
        await using var h = new Harness();
        await using (var bad = await h.ConnectAsync())
        {
            await bad.WriteAsync(new byte[] { 50, 0, 0, 0, (byte)'{' }, h.Deadline.Token);
            await bad.FlushAsync(h.Deadline.Token);
        }
        await h.AssertHelloWorksAsync();
    }

    [Fact]
    public async Task Fifth_connection_waits_until_one_of_four_closes()
    {
        await using var h = new Harness();
        var first = new List<NamedPipeClientStream>();
        for (var i = 0; i < PipeServer.MaxConnections; i++)
        {
            var c = await h.ConnectAsync();
            await FrameCodec.WriteAsync(c, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(c, h.Deadline.Token));
            first.Add(c);
        }

        var fifth = new NamedPipeClientStream(".", h.Name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await using var _ = fifth;
        var fifthServed = Task.Run(async () =>
        {
            await fifth.ConnectAsync(h.Deadline.Token);
            await FrameCodec.WriteAsync(fifth, Hello(), h.Deadline.Token);
            return await FrameCodec.ReadAsync(fifth, h.Deadline.Token);
        });
        var early = await Task.WhenAny(fifthServed, Task.Delay(500));
        Assert.NotSame(fifthServed, early);

        first[0].Dispose();
        var reply = await fifthServed.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(reply!["ok"]!.GetValue<bool>());
        foreach (var c in first.Skip(1)) c.Dispose();
    }

    private static async Task<bool> WaitUntilAsync(Func<bool> cond)
    {
        for (var i = 0; i < 200 && !cond(); i++) await Task.Delay(50);
        return cond();
    }

    [Theory]
    [InlineData(0)]
    [InlineData(65)]
    public void Max_connections_out_of_range_throws(int n)
    {
        var log = new JsonLineChannelLog(new StringWriter());
        var conn = new ChannelConnection(new AcceptHello(), new MethodRegistry(), log);
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log, maxConnections: n));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(PipeServer.MaxConnectionsLimit)]
    public void Max_connections_at_the_bounds_is_accepted(int n)
    {
        var log = new JsonLineChannelLog(new StringWriter());
        var conn = new ChannelConnection(new AcceptHello(), new MethodRegistry(), log);
        _ = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log, maxConnections: n);
    }

    [Fact]
    public async Task Eight_connections_served_and_ninth_waits_when_cap_is_eight()
    {
        await using var h = new Harness(maxConnections: 8);
        var first = new List<NamedPipeClientStream>();
        for (var i = 0; i < 8; i++)
        {
            var c = await h.ConnectAsync();
            await FrameCodec.WriteAsync(c, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(c, h.Deadline.Token));
            first.Add(c);
        }
        var ninth = new NamedPipeClientStream(".", h.Name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await using var _ = ninth;
        var ninthServed = Task.Run(async () =>
        {
            await ninth.ConnectAsync(h.Deadline.Token);
            await FrameCodec.WriteAsync(ninth, Hello(), h.Deadline.Token);
            return await FrameCodec.ReadAsync(ninth, h.Deadline.Token);
        });
        Assert.NotSame(ninthServed, await Task.WhenAny(ninthServed, Task.Delay(500)));
        first[0].Dispose();
        Assert.True((await ninthServed.WaitAsync(TimeSpan.FromSeconds(10)))!["ok"]!.GetValue<bool>());
        foreach (var c in first.Skip(1)) c.Dispose();
    }

    [Fact]
    public async Task Closed_callback_fires_once_with_handler_connection_id_on_client_disconnect()
    {
        var closed = new List<string>();
        var hello = new AcceptHello();
        await using var h = new Harness(onClosed: ctx => { lock (closed) closed.Add(ctx.ConnectionId); }, hello: hello);
        await h.AssertHelloWorksAsync();
        Assert.True(await WaitUntilAsync(() => { lock (closed) return closed.Count > 0; }));
        await Task.Delay(300);
        lock (closed) Assert.Equal(new[] { hello.LastId! }, closed);
    }

    [Fact]
    public async Task Closed_callback_fires_once_on_hello_timeout()
    {
        var closed = new List<string>();
        var hello = new StuckHello();
        await using var h = new Harness(onClosed: ctx => { lock (closed) closed.Add(ctx.ConnectionId); }, hello: hello,
            options: new ChannelConnectionOptions { HelloTimeout = TimeSpan.FromMilliseconds(100) });
        await using var client = await h.ConnectAsync();
        await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
        var reply = await FrameCodec.ReadAsync(client, h.Deadline.Token);
        Assert.Equal("DEADLINE_EXCEEDED", reply!["error"]!["code"]!.GetValue<string>());
        Assert.True(await WaitUntilAsync(() => { lock (closed) return closed.Count > 0; }));
        await Task.Delay(300);
        lock (closed) Assert.Equal(new[] { hello.LastId! }, closed);
    }

    [Fact]
    public async Task Closed_callback_fires_once_on_shutdown_cancellation()
    {
        var closed = new List<string>();
        var hello = new AcceptHello();
        var h = new Harness(onClosed: ctx => { lock (closed) closed.Add(ctx.ConnectionId); }, hello: hello);
        await using var client = await h.ConnectAsync();
        await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
        Assert.NotNull(await FrameCodec.ReadAsync(client, h.Deadline.Token));
        await h.DisposeAsync();
        lock (closed) Assert.Equal(new[] { hello.LastId! }, closed);
    }

    [Fact]
    public async Task Throwing_closed_callback_does_not_stop_the_server()
    {
        var calls = 0;
        await using var h = new Harness(onClosed: _ => { Interlocked.Increment(ref calls); throw new InvalidOperationException("boom"); });
        await h.AssertHelloWorksAsync();
        Assert.True(await WaitUntilAsync(() => Volatile.Read(ref calls) >= 1));
        await h.AssertHelloWorksAsync();
        Assert.True(await WaitUntilAsync(() => Volatile.Read(ref calls) >= 2));
        Assert.True(await WaitUntilAsync(() => h.LogText.ToString().Contains("InvalidOperationException")));
    }

    [Fact]
    public async Task Churn_never_leaves_the_pipe_name_without_an_open_handle()
    {
        var factory = new RecordingFactory();
        await using var h = new Harness(factory);
        for (var round = 0; round < 5; round++)
        {
            var clients = new List<NamedPipeClientStream>();
            for (var i = 0; i < PipeServer.MaxConnections + 1; i++) clients.Add(await h.ConnectAsync());
            // Close in an order that finishes served connections while one is held.
            foreach (var c in clients) { c.Dispose(); await Task.Yield(); }
            await h.AssertHelloWorksAsync();
        }
        Assert.True(factory.MinOpenBeforeCreate >= 1, $"open handles dropped to {factory.MinOpenBeforeCreate}");
        Assert.True(factory.OpenNow() >= 1);
    }

    [Fact]
    public async Task Failed_replacement_is_logged_and_retried_while_connections_are_served()
    {
        var factory = new RecordingFactory();
        await using var h = new Harness(factory);
        factory.FailNext = 2;
        await using var client = await h.ConnectAsync();
        await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
        Assert.NotNull(await FrameCodec.ReadAsync(client, h.Deadline.Token));
        Assert.Contains("pipe.instance_failed", h.LogText.ToString());
        await h.AssertHelloWorksAsync(); // listener recreated after back-off
    }

    [Fact]
    public async Task Replacement_failure_then_only_client_disconnects_keeps_the_handle_and_serves_again()
    {
        var factory = new RecordingFactory { FailNext = 1 };
        await using var h = new Harness(factory);
        await using (var client = await h.ConnectAsync())
        {
            await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(client, h.Deadline.Token));
        }
        Assert.False(h.Run.IsCompleted);
        await h.AssertHelloWorksAsync();
        Assert.False(h.Run.IsCompleted);
        Assert.True(factory.OpenNow() >= 1);
        Assert.Contains("pipe.instance_failed", h.LogText.ToString());
    }

    [Fact]
    public async Task Growth_always_failing_serves_one_client_at_a_time_on_the_recycled_instance()
    {
        var factory = new RecordingFactory { FailAfterFirst = true };
        await using var h = new Harness(factory);
        for (var i = 0; i < 20; i++) await h.AssertHelloWorksAsync();
        Assert.Equal(1, factory.Created);
        Assert.Equal(1, factory.OpenNow());
        Assert.Equal(0, factory.Disposed);
        Assert.False(h.Run.IsCompleted);
        await h.DisposeAsync();
        Assert.Equal(new[] { 1 }, factory.DisposeCounts());
    }

    [Fact]
    public async Task Persistent_reset_failure_keeps_the_broken_instance_until_growth_succeeds()
    {
        var factory = new RecordingFactory { FailAfterFirst = true };
        await using var h = new Harness(factory, _ => throw new IOException("boom"));
        await using (var client = await h.ConnectAsync())
        {
            await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(client, h.Deadline.Token));
            while (!h.LogText.ToString().Contains("pipe.instance_failed")) await Task.Yield();
        }
        while (!h.LogText.ToString().Contains("pipe.instance_reset_failed")) await Task.Yield();
        Assert.Equal(0, factory.Disposed);
        Assert.Equal(1, factory.OpenNow());
        factory.FailNext = 2;
        factory.FailAfterFirst = false;
        while (factory.Disposed == 0) await Task.Delay(5, h.Deadline.Token);
        Assert.Equal(1, factory.Disposed);
        Assert.Equal(1, factory.OpenNow());
        Assert.False(h.Run.IsCompleted);
        await h.AssertHelloWorksAsync();
        Assert.True(factory.MinOpenBeforeCreate >= 1);
        await h.DisposeAsync();
        Assert.All(factory.DisposeCounts(), n => Assert.Equal(1, n));
    }

    [Fact]
    public async Task Healthy_turnover_creates_two_instances_and_disposes_each_once_at_shutdown()
    {
        var factory = new RecordingFactory();
        var recycled = new SemaphoreSlim(0);
        await using var h = new Harness(factory, s => { s.Disconnect(); recycled.Release(); });
        for (var i = 0; i < 20; i++)
        {
            await h.AssertHelloWorksAsync();
            await recycled.WaitAsync(h.Deadline.Token); // the next client starts after the server recycled this instance
            Assert.Equal(0, factory.Disposed);
            Assert.True(factory.OpenNow() >= 1);
        }
        // The first listener, plus the eager listener created when client 1 was accepted.
        Assert.Equal(2, factory.Created);
        Assert.Equal(0, factory.Disposed);
        await h.DisposeAsync();
        Assert.Equal(new[] { 1, 1 }, factory.DisposeCounts());
    }

    [Fact]
    public async Task Cancelling_with_two_served_and_one_idle_disposes_each_instance_once()
    {
        var factory = new RecordingFactory();
        var recycled = new SemaphoreSlim(0);
        await using var h = new Harness(factory, s => { s.Disconnect(); recycled.Release(); });
        var clients = new List<NamedPipeClientStream>();
        for (var i = 0; i < 3; i++)
        {
            var c = await h.ConnectAsync();
            await FrameCodec.WriteAsync(c, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(c, h.Deadline.Token));
            clients.Add(c);
        }
        // Three served instances plus the eager listener. Recycling the third leaves
        // two served, one idle and the listener; no later connect consumes the idle one.
        clients[2].Dispose();
        await recycled.WaitAsync(h.Deadline.Token);
        Assert.Equal(4, factory.Created);
        Assert.Equal(0, factory.Disposed);
        await h.DisposeAsync();
        Assert.All(factory.DisposeCounts(), n => Assert.Equal(1, n));
        foreach (var c in clients) c.Dispose();
    }

    [Fact]
    public async Task Concurrent_then_sequential_clients_stay_within_the_pool_without_disposing()
    {
        var factory = new RecordingFactory();
        await using var h = new Harness(factory);
        var clients = new List<NamedPipeClientStream>();
        for (var i = 0; i < PipeServer.MaxConnections; i++)
        {
            var c = await h.ConnectAsync();
            await FrameCodec.WriteAsync(c, Hello(), h.Deadline.Token);
            Assert.NotNull(await FrameCodec.ReadAsync(c, h.Deadline.Token));
            clients.Add(c);
        }
        foreach (var c in clients) c.Dispose();
        for (var i = 0; i < 20; i++) await h.AssertHelloWorksAsync();
        Assert.True(factory.Created <= PipeServer.MaxConnections + 1, $"created {factory.Created}");
        Assert.Equal(0, factory.Disposed);
        Assert.True(factory.OpenNow() >= 1);
        await h.DisposeAsync();
        Assert.All(factory.DisposeCounts(), n => Assert.Equal(1, n));
    }

    [Fact]
    public async Task Cancelling_stops_server_and_disconnects_clients()
    {
        await using var h = new Harness();
        await using var client = await h.ConnectAsync();
        await FrameCodec.WriteAsync(client, Hello(), h.Deadline.Token);
        Assert.NotNull(await FrameCodec.ReadAsync(client, h.Deadline.Token));

        h.Cancel();
        await h.Run.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Null(await FrameCodec.ReadAsync(client, h.Deadline.Token));
    }

    [Fact]
    public async Task Session_zero_exits_4_without_touching_pipe_or_lock()
    {
        var factory = new CountingFactory();
        var lockCalls = 0;
        var err = new StringWriter();
        var log = new JsonLineChannelLog(new StringWriter());
        var server = new PipeServer(factory, new NullPeerProcessIdProvider(),
            new ChannelConnection(new AcceptHello(), new MethodRegistry(), log), log);
        var code = await AgentHost.RunAsync(new AgentHostOptions(), new FixedUserIdentity(RandomSid()),
            n => { lockCalls++; return new NamedMutexSingletonLock(n); }, server.RunAsync, err,
            CancellationToken.None, new DenySessionGuard());
        Assert.Equal(4, code);
        Assert.Equal(0, factory.Calls);
        Assert.Equal(0, lockCalls);
        Assert.Single(err.ToString().TrimEnd().Split('\n'));
    }

    private sealed class DenySessionGuard : ISessionGuard
    {
        public bool IsAllowed() => false;
    }

    [WindowsFact]
    [Trait("Requires", "Windows")]
    public void Windows_pipe_acl_has_a_single_rule_for_the_current_sid()
    {
        if (!OperatingSystem.IsWindows()) return;
        var identity = new WindowsUserIdentity();
        using var pipe = new WindowsPipeFactory(identity).Create(PipeNames.PipeShortName(RandomSid()), true);
        var rules = pipe.GetAccessControl().GetAccessRules(true, false, typeof(System.Security.Principal.SecurityIdentifier));
        var rule = Assert.Single(rules.Cast<System.Security.AccessControl.AuthorizationRule>());
        Assert.Equal(identity.GetUserSid(), rule.IdentityReference.Value);
    }

    [WindowsFact]
    [Trait("Requires", "Windows")]
    public async Task Windows_second_first_instance_fails_while_server_runs()
    {
        if (!OperatingSystem.IsWindows()) return;
        var name = PipeNames.PipeShortName(RandomSid());
        var log = new JsonLineChannelLog(new StringWriter());
        var server = new PipeServer(new WindowsPipeFactory(new WindowsUserIdentity()), new WindowsPeerProcessIdProvider(),
            new ChannelConnection(new AcceptHello(), new MethodRegistry(), log), log);
        using var cts = new CancellationTokenSource();
        var run = server.RunAsync(name, cts.Token);
        await Task.Delay(200);
        Assert.ThrowsAny<Exception>(() => new NamedPipeServerStream(name, PipeDirection.InOut, 4,
            PipeTransmissionMode.Byte, PipeOptions.FirstPipeInstance));
        cts.Cancel();
        await run.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [WindowsFact]
    [Trait("Requires", "Windows")]
    public async Task Windows_client_process_id_is_this_process()
    {
        if (!OperatingSystem.IsWindows()) return;
        var name = PipeNames.PipeShortName(RandomSid());
        using var server = new WindowsPipeFactory(new WindowsUserIdentity()).Create(name, true);
        using var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await Task.WhenAll(server.WaitForConnectionAsync(), client.ConnectAsync());
        Assert.Equal(Environment.ProcessId, new WindowsPeerProcessIdProvider().GetClientProcessId(server));
    }
}
