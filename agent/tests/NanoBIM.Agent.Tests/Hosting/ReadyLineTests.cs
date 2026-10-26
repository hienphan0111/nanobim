using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Pipes;
using Xunit;

namespace NanoBIM.Agent.Tests.Hosting;

public class ReadyLineTests
{
    private static string RandomSid() => $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";

    private sealed class AcceptHello : IHelloHandler
    {
        public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
            => new(HelloOutcome.Accept(new JsonObject()));
    }

    private sealed class OrderFactory(List<string> events) : IPipeFactory
    {
        public NamedPipeServerStream Create(string pipeShortName, bool first)
        {
            lock (events) events.Add("create");
            return new DefaultPipeFactory().Create(pipeShortName, first);
        }
    }

    private sealed class ThrowingFactory : IPipeFactory
    {
        public NamedPipeServerStream Create(string pipeShortName, bool first) => throw new IOException("taken");
    }

    private sealed class RecordingWriter(List<string> events) : StringWriter
    {
        public override void Write(string? value) { lock (events) events.Add("write"); base.Write(value); }
    }

    private sealed class Harness(IPipeFactory factory, string sid, TextWriter stdout, TextWriter stderr)
    {
        public readonly CancellationTokenSource Cts = new();

        public Task<int> Run(ISessionGuard? sessionGuard = null)
        {
            var log = new JsonLineChannelLog(stderr);
            var ready = new ReadySignal(stdout, stderr, PipeNames.PipePath(sid));
            var server = new PipeServer(factory, new NullPeerProcessIdProvider(),
                new ChannelConnection(new AcceptHello(), new MethodRegistry(), log), log, onFirstInstance: ready.Signal);
            return AgentHost.RunAsync(new AgentHostOptions(), new FixedUserIdentity(sid),
                n => new NamedMutexSingletonLock(n), server.RunAsync, stderr, Cts.Token, sessionGuard);
        }
    }

    [Fact]
    public async Task Writes_one_listening_line_after_the_first_instance_is_created()
    {
        var sid = RandomSid();
        var events = new List<string>();
        var stdout = new RecordingWriter(events);
        var h = new Harness(new OrderFactory(events), sid, stdout, new StringWriter());
        var run = h.Run();
        await Task.Delay(300);
        h.Cts.Cancel();
        Assert.Equal(0, await run.WaitAsync(TimeSpan.FromSeconds(5)));

        Assert.Equal("create", events[0]);
        Assert.Equal(1, events.Count(e => e == "write"));
        var text = stdout.ToString();
        Assert.EndsWith("\n", text);
        Assert.DoesNotContain("\r", text);
        var line = text[..^1];
        Assert.DoesNotContain("\n", line);
        Assert.Equal($"{{\"event\":\"listening\",\"pipe\":{System.Text.Json.JsonSerializer.Serialize(PipeNames.PipePath(sid))}}}", line);
        var json = JsonNode.Parse(line)!;
        Assert.Equal("listening", (string?)json["event"]);
        Assert.Matches(@"^\\\\\.\\pipe\\mach-bim-agent-[0-9a-f]{32}$", (string?)json["pipe"]);
    }

    [Fact]
    public async Task Several_connections_never_write_a_second_line()
    {
        var sid = RandomSid();
        var stdout = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), sid, stdout, new StringWriter());
        var run = h.Run();
        for (var round = 0; round < 2; round++)
        {
            var clients = new List<NamedPipeClientStream>();
            for (var i = 0; i < 6; i++)
            {
                var c = new NamedPipeClientStream(".", PipeNames.PipeShortName(sid), PipeDirection.InOut, PipeOptions.Asynchronous);
                await c.ConnectAsync(5000);
                clients.Add(c);
            }
            foreach (var c in clients) c.Dispose();
            await Task.Delay(200);
        }
        h.Cts.Cancel();
        Assert.Equal(0, await run.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Single(stdout.ToString().TrimEnd('\n').Split('\n'));
    }

    [Fact]
    public async Task Pipe_name_in_use_exits_3_with_empty_stdout()
    {
        var stdout = new StringWriter();
        var h = new Harness(new ThrowingFactory(), RandomSid(), stdout, new StringWriter());
        Assert.Equal(AgentHost.ExitAlreadyRunning, await h.Run());
        Assert.Equal("", stdout.ToString());
    }

    [Fact]
    public async Task Held_mutex_exits_3_with_empty_stdout()
    {
        var sid = RandomSid();
        using var held = new NamedMutexSingletonLock(PipeNames.MutexName(sid));
        Assert.True(held.TryAcquire());
        var stdout = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), sid, stdout, new StringWriter());
        Assert.Equal(AgentHost.ExitAlreadyRunning, await h.Run());
        Assert.Equal("", stdout.ToString());
    }

    [Fact]
    public async Task Session_zero_exits_4_with_empty_stdout()
    {
        var stdout = new StringWriter();
        var err = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), RandomSid(), stdout, err);
        Assert.Equal(AgentHost.ExitSessionZero, await h.Run(new Deny()).WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal("", stdout.ToString());
    }

    private sealed class Deny : ISessionGuard { public bool IsAllowed() => false; }

    private sealed class ClosedWriter : StringWriter
    {
        public override void Write(string? value) => throw new IOException("broken pipe");
    }

    private sealed class FlushFailingWriter : StringWriter
    {
        public override void Flush() => throw new IOException("broken pipe");
    }

    [Fact]
    public async Task Failed_ready_flush_shuts_down_with_0_and_logs()
    {
        var err = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), RandomSid(), new FlushFailingWriter(), err);
        Assert.Equal(0, await h.Run().WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Contains("ready_line_failed", err.ToString());
    }

    [Fact]
    public async Task Failed_ready_write_shuts_down_with_0_and_logs()
    {
        var err = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), RandomSid(), new ClosedWriter(), err);
        Assert.Equal(0, await h.Run().WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Contains("ready_line_failed", err.ToString());
    }

    [Fact]
    public async Task Stdin_eof_cancels_and_discards_content()
    {
        var sid = RandomSid();
        var stdout = new StringWriter();
        var err = new StringWriter();
        var h = new Harness(new DefaultPipeFactory(), sid, stdout, err);
        var run = h.Run();
        using var stdin = new AnonymousPipeServerStream(PipeDirection.Out);
        using var reader = new AnonymousPipeClientStream(PipeDirection.In, stdin.ClientSafePipeHandle);
        var watch = StdinWatcher.WatchAsync(reader, () => h.Cts.Cancel());
        stdin.Write("SENTINEL-SECRET\n"u8);
        stdin.Flush();
        await Task.Delay(300);
        Assert.False(run.IsCompleted);
        stdin.Dispose();
        Assert.Equal(0, await run.WaitAsync(TimeSpan.FromSeconds(5)));
        await watch.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.DoesNotContain("SENTINEL", stdout.ToString());
        Assert.DoesNotContain("SENTINEL", err.ToString());

        using var client = new NamedPipeClientStream(".", PipeNames.PipeShortName(sid));
        await Assert.ThrowsAnyAsync<Exception>(() => client.ConnectAsync(500));
    }

    [Fact]
    public async Task Ctrl_c_style_cancellation_returns_0()
    {
        var h = new Harness(new DefaultPipeFactory(), RandomSid(), new StringWriter(), new StringWriter());
        var run = h.Run();
        await Task.Delay(200);
        h.Cts.Cancel();
        Assert.Equal(0, await run.WaitAsync(TimeSpan.FromSeconds(5)));
    }
}
