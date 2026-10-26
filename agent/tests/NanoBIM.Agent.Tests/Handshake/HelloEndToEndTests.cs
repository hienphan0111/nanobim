using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class HelloEndToEndTests
{
    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class SyncWriter : StringWriter
    {
        private readonly object _gate = new();
        public override void WriteLine(string? value) { lock (_gate) base.WriteLine(value); }
        public override void Write(string? value) { lock (_gate) base.Write(value); }
        public override string ToString() { lock (_gate) return base.ToString(); }
    }

    private static async Task<(NamedPipeClientStream Client, Func<Task> Stop, SyncWriter Log)> StartAsync(CancellationToken ct, IPeerProcessCheck? peer = null)
    {
        var sid = $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";
        var name = PipeNames.PipeShortName(sid);
        var logText = new SyncWriter();
        var log = new JsonLineChannelLog(logText);
        var registry = new MethodRegistry();
        PingMethod.Register(registry);
        var hello = new HelloHandler(new FixedHash(Fixtures.ExpectedHash), peer ?? new SkippedPeerProcessCheck());
        var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), new ChannelConnection(hello, registry, log), log);
        var cts = new CancellationTokenSource();
        var run = server.RunAsync(name, cts.Token);
        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(ct);
        return (client, async () =>
        {
            client.Dispose();
            cts.Cancel();
            try { await run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            finally { cts.Dispose(); }
        }, logText);
    }

    private static JsonObject Request(int id, string method, JsonNode? payload = null) =>
        new() { ["method"] = method, ["payload"] = payload ?? new JsonObject(), ["requestId"] = id };

    [Fact]
    public async Task Golden_hello_then_ping_unknown_and_second_hello()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var (client, stop, logText) = await StartAsync(deadline.Token);
        try
        {
            var golden = Fixtures.HelloRequestFrameBytes();
            await client.WriteAsync(golden, deadline.Token);
            await client.FlushAsync(deadline.Token);
            var reply = (await FrameCodec.ReadAsync(client, deadline.Token))!;
            var result = reply["result"]!.AsObject();
            Assert.Equal(new string('c', 64), result["nonce"]!.GetValue<string>());
            Assert.Equal(Fixtures.ExpectedHash, result["agentBuildHash"]!.GetValue<string>());
            Assert.Equal(new[] { "bridgeVersion", "nonce", "agentBuildHash", "capabilities", "acceptedAt" }, result.Select(p => p.Key));
            Assert.Empty(result["capabilities"]!.AsArray());

            await FrameCodec.WriteAsync(client, Request(2, "agent.ping"), deadline.Token);
            var ping = (await FrameCodec.ReadAsync(client, deadline.Token))!;
            Assert.Empty(ping["result"]!.AsObject());

            await FrameCodec.WriteAsync(client, Request(3, "agent.nope"), deadline.Token);
            var nope = (await FrameCodec.ReadAsync(client, deadline.Token))!;
            Assert.Equal("METHOD_NOT_FOUND", nope["error"]!["code"]!.GetValue<string>());

            await FrameCodec.WriteAsync(client, Request(4, "channel.hello", Fixtures.HelloExample()), deadline.Token);
            var again = (await FrameCodec.ReadAsync(client, deadline.Token))!;
            Assert.Equal("CHANNEL_HELLO_REQUIRED", again["error"]!["code"]!.GetValue<string>());
            Assert.Null(await FrameCodec.ReadAsync(client, deadline.Token));

            var logs = logText.ToString();
            Assert.Contains("hello.ok", logs);
            Assert.DoesNotContain(new string('c', 64), logs);
            Assert.DoesNotContain(Fixtures.ExpectedHash, logs);
        }
        finally { await stop(); }
    }

    [Theory]
    [InlineData("HELLO_INVALID")]
    [InlineData("AGENT_BUILD_HASH_MISMATCH")]
    [InlineData("PEER_MISMATCH")]
    public async Task Rejection_replies_and_closes_without_leaking_values_to_the_log(string code)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var (client, stop, logText) = await StartAsync(deadline.Token,
            code == "PEER_MISMATCH" ? new WindowsPeerProcessCheck() : null);
        try
        {
            var hello = Fixtures.HelloExample();
            if (code == "HELLO_INVALID") hello["clientProcessId"] = JsonNode.Parse("1.00000000000000001");
            if (code == "AGENT_BUILD_HASH_MISMATCH") hello["expectedAgentBuildHash"] = new string('e', 64);
            await FrameCodec.WriteAsync(client, Request(1, "channel.hello", hello), deadline.Token);
            var reply = (await FrameCodec.ReadAsync(client, deadline.Token))!;
            Assert.Equal(code, reply["error"]!["code"]!.GetValue<string>());
            Assert.Null(await FrameCodec.ReadAsync(client, deadline.Token));
            var logs = logText.ToString();
            Assert.Contains("hello.rejected", logs);
            Assert.Contains(code, logs);
            Assert.DoesNotContain(new string('a', 64), logs);
            Assert.DoesNotContain(Fixtures.ExpectedHash, logs);
            Assert.DoesNotContain(new string('e', 64), logs);
            Assert.DoesNotContain(new string('c', 64), logs);
        }
        finally { await stop(); }
    }
}
