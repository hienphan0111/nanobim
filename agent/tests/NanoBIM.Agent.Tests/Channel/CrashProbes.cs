using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Logging;

namespace NanoBIM.Agent.Tests.Channel;

/// <summary>
/// Entry point of the test assembly. With no arguments it does nothing (the test host drives xunit);
/// <c>probe &lt;name&gt;</c> runs one crash scenario in this child process and prints its outcome on stdout.
/// A runtime-triggered cancellation that throws cannot be caught in-process, so a crash shows as exit code != 0.
/// </summary>
public static class CrashProbes
{
    public static async Task<int> Main(string[] args)
    {
        if (args.Length != 2 || args[0] != "probe") return 0;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var outcome = args[1] switch
        {
            "hello-timeout" => await HelloTimeoutAsync(timeout.Token),
            "caller-cancel" => await CallerCancelAsync(timeout.Token),
            "request-deadline" => await RequestDeadlineAsync(timeout.Token),
            _ => "unknown-probe",
        };
        Console.Out.WriteLine(outcome);
        return 0;
    }

    private sealed class Pipe
    {
        private readonly System.Threading.Channels.Channel<byte[]> _chunks = System.Threading.Channels.Channel.CreateUnbounded<byte[]>();
        private byte[] _current = [];
        private int _offset;
        public void Write(ReadOnlyMemory<byte> data) => _chunks.Writer.TryWrite(data.ToArray());

        public async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct)
        {
            while (_offset >= _current.Length)
            {
                if (!await _chunks.Reader.WaitToReadAsync(ct)) return 0;
                if (_chunks.Reader.TryRead(out var next)) { _current = next; _offset = 0; }
            }
            var n = Math.Min(buffer.Length, _current.Length - _offset);
            _current.AsMemory(_offset, n).CopyTo(buffer);
            _offset += n;
            return n;
        }
    }

    private sealed class Duplex(Pipe input, Pipe output) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => input.ReadAsync(buffer, ct);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            output.Write(buffer);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class Hello(Func<CancellationToken, Task<HelloOutcome>> impl) : IHelloHandler
    {
        public async ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct) => await impl(ct);
    }

    private sealed class NullLog : IChannelLog
    {
        public void ConnectionAccepted(string connectionId) { }
        public void HelloOk(string connectionId) { }
        public void HelloRejected(string connectionId, string code) { }
        public void RequestError(string connectionId, string? method, string code) { }
        public void RequestCancelFailed(string connectionId, string? method) { }
        public void ConnectionClosed(string connectionId, string reason) { }
    }

    private static HelloOutcome Ok() => HelloOutcome.Accept(new JsonObject());

    private static byte[] Req(long id, string method) =>
        FrameCodec.Encode(new JsonObject { ["requestId"] = id, ["method"] = method, ["payload"] = new JsonObject() });

    // The handler registers a callback that throws, then waits for cancellation and keeps running a bit after it.
    private static async Task<HelloOutcome> ThrowingHelloAsync(CancellationToken ct)
    {
        ct.Register(static () => throw new InvalidOperationException("boom from hello callback"));
        try { await Task.Delay(Timeout.Infinite, ct); } catch (OperationCanceledException) { }
        await Task.Delay(100, CancellationToken.None);
        return Ok();
    }

    private static async Task<string> HelloTimeoutAsync(CancellationToken ct)
    {
        var c2s = new Pipe();
        var s2c = new Pipe();
        var conn = new ChannelConnection(
            new Hello(ThrowingHelloAsync), new MethodRegistry(), new NullLog(),
            new ChannelConnectionOptions { HelloTimeout = TimeSpan.FromMilliseconds(200) });
        c2s.Write(Req(1, "channel.hello"));
        var reason = await conn.RunAsync(new Duplex(c2s, s2c), new ConnectionContext("probe"), ct);
        return "reason=" + reason;
    }

    private static MethodRegistry ThrowingRegistry(TaskCompletionSource started, TimeSpan? deadline, TaskCompletionSource finished)
    {
        var registry = new MethodRegistry();
        registry.Register("agent.slow", async (_, token) =>
        {
            token.Register(static () => throw new InvalidOperationException("boom from handler callback"));
            started.TrySetResult();
            try { await Task.Delay(Timeout.Infinite, token); } catch (OperationCanceledException) { }
            await Task.Delay(100, CancellationToken.None);
            finished.TrySetResult();
            return null;
        }, deadline);
        return registry;
    }

    private static async Task<string> CallerCancelAsync(CancellationToken ct)
    {
        var c2s = new Pipe();
        var s2c = new Pipe();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var conn = new ChannelConnection(new Hello(_ => Task.FromResult(Ok())), ThrowingRegistry(started, null, finished), new NullLog());
        c2s.Write(Req(1, "channel.hello"));
        c2s.Write(Req(2, "agent.slow"));
        using var caller = new CancellationTokenSource();
        var run = conn.RunAsync(new Duplex(c2s, s2c), new ConnectionContext("probe"), caller.Token);
        await started.Task.WaitAsync(ct);
        caller.CancelAfter(TimeSpan.FromMilliseconds(50)); // cancel-owned: the caller's own CTS, as in production
        var reason = await run;
        return $"reason={reason};handlerFinished={finished.Task.IsCompleted}";
    }

    private static async Task<string> RequestDeadlineAsync(CancellationToken ct)
    {
        var c2s = new Pipe();
        var s2c = new Pipe();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var conn = new ChannelConnection(
            new Hello(_ => Task.FromResult(Ok())), ThrowingRegistry(started, TimeSpan.FromMilliseconds(200), finished), new NullLog());
        c2s.Write(Req(1, "channel.hello"));
        c2s.Write(Req(2, "agent.slow"));
        using var caller = new CancellationTokenSource();
        var run = conn.RunAsync(new Duplex(c2s, s2c), new ConnectionContext("probe"), caller.Token);
        var client = new Duplex(s2c, c2s);
        await FrameCodec.ReadAsync(client, ct); // hello reply
        var reply = await FrameCodec.ReadAsync(client, ct);
        var code = reply?["error"]?["code"]?.GetValue<string>();
        caller.Cancel();
        var reason = await run;
        return $"code={code};reason={reason};handlerFinished={finished.Task.IsCompleted}";
    }
}
