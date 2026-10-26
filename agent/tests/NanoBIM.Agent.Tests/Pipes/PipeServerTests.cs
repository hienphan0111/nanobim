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

        public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
        {
            LastPeer = ctx.PeerProcessId;
            return new(HelloOutcome.Accept(new JsonObject { ["ok"] = "fake" }));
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

    private sealed class Harness : IAsyncDisposable
    {
        private readonly CancellationTokenSource _cts = new();
        public CancellationTokenSource Deadline { get; } = new(TimeSpan.FromSeconds(20));
        public string Name { get; } = PipeNames.PipeShortName(RandomSid());
        public Task Run { get; }
        public StringWriter LogText { get; } = new();

        public Harness()
        {
            var log = new JsonLineChannelLog(LogText);
            var conn = new ChannelConnection(new AcceptHello(), new MethodRegistry(), log);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log);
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

        public async ValueTask DisposeAsync()
        {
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
