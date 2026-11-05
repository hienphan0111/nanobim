using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Logging;
using Xunit;

namespace NanoBIM.Agent.Tests.Channel;

public class ChannelConnectionTests
{
    private const string NonceSentinel = "NONCE-SENTINEL-7f3a";
    private const string PayloadSentinel = "PAYLOAD-SENTINEL-91bc";
    private const string ResultSentinel = "RESULT-SENTINEL-55de";

    private sealed class ByteQueue
    {
        private readonly System.Threading.Channels.Channel<byte[]> _chunks = System.Threading.Channels.Channel.CreateUnbounded<byte[]>();
        private byte[] _current = Array.Empty<byte>();
        private int _offset;

        public void Write(ReadOnlyMemory<byte> data) => _chunks.Writer.TryWrite(data.ToArray());
        public void Complete() => _chunks.Writer.TryComplete();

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

    private sealed class DuplexStream : Stream
    {
        private readonly ByteQueue _in;
        private readonly ByteQueue _out;

        public DuplexStream(ByteQueue input, ByteQueue output)
        {
            _in = input;
            _out = output;
        }

        public void CompleteWriting() => _out.Complete();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override Task FlushAsync(CancellationToken ct) => Task.CompletedTask;
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => _in.ReadAsync(buffer, ct);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public volatile Task? WriteGate;

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            if (WriteGate is { } gate) await gate.WaitAsync(ct);
            _out.Write(buffer);
        }
    }

    private sealed class StuckWriteStream : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            var n = await _request.ReadAsync(buffer, ct);
            if (n > 0) return n;
            await Task.Delay(Timeout.Infinite, ct);
            return 0;
        }

        private readonly MemoryStream _request = new(FrameCodec.Encode(Request(1, "agent.slow", new JsonObject())));
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default) =>
            new(Task.Delay(Timeout.Infinite, CancellationToken.None));
    }

    private sealed class FakeHello : IHelloHandler
    {
        public Func<JsonNode, CancellationToken, ValueTask<HelloOutcome>> Impl { get; set; } =
            (_, _) => new ValueTask<HelloOutcome>(HelloOutcome.Accept(new JsonObject { ["nonce"] = NonceSentinel }));

        public int Calls;

        public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
        {
            Interlocked.Increment(ref Calls);
            return Impl(payload, ct);
        }
    }

    private sealed class Harness : IAsyncDisposable
    {
        private readonly DuplexStream _client;
        private readonly DuplexStream _server;
        private readonly CancellationTokenSource _cts = new();
        private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(10));
        public FakeHello Hello { get; } = new();
        public MethodRegistry Registry { get; } = new();
        public StringWriter LogText { get; } = new();
        public Task<CloseReason> Run { get; }

        public Harness(ChannelConnectionOptions? options = null)
        {
            var c2s = new ByteQueue();
            var s2c = new ByteQueue();
            _client = new DuplexStream(s2c, c2s);
            var server = _server = new DuplexStream(c2s, s2c);
            var conn = new ChannelConnection(Hello, Registry, new JsonLineChannelLog(LogText), options);
            Run = Task.Run(async () =>
            {
                var reason = await conn.RunAsync(server, new ConnectionContext("conn-1"), _cts.Token);
                server.CompleteWriting(); // the pipe server closes its end after RunAsync returns
                return reason;
            });
        }

        public void SetWriteGate(Task? gate) => _server.WriteGate = gate;
        public void Cancel() => _cts.Cancel();
        public void Eof() => _client.CompleteWriting();

        public async Task Send(JsonObject frame) =>
            await FrameCodec.WriteAsync(_client, frame, _timeout.Token);

        public async Task SendRaw(byte[] bytes)
        {
            await _client.WriteAsync(bytes, _timeout.Token);
            await _client.FlushAsync(_timeout.Token);
        }

        public async Task<JsonObject?> Read() => await FrameCodec.ReadAsync(_client, _timeout.Token);

        public async Task<JsonObject> Reply() => (await Read())!;

        public async Task<CloseReason> Closed() => await Run.WaitAsync(_timeout.Token);

        public async Task HandshakeAsync()
        {
            await Send(Request(1, "channel.hello", new JsonObject { ["nonce"] = NonceSentinel }));
            Assert.True((await Reply())["ok"]!.GetValue<bool>());
        }

        public async ValueTask DisposeAsync()
        {
            _cts.Cancel();
            try { await Run; } catch (OperationCanceledException) { }
        }
    }

    private static JsonObject Request(long id, string method, JsonNode? payload) =>
        new() { ["requestId"] = id, ["method"] = method, ["payload"] = payload };

    private static byte[] RawFrame(byte[] body) =>
        BitConverter.GetBytes((uint)body.Length).Concat(body).ToArray();

    private static string ErrorCode(JsonObject reply) => reply["error"]!["code"]!.GetValue<string>();

    private static ValueTask<JsonNode?> Ok(JsonNode? _, CancellationToken __) =>
        new(new JsonObject { ["v"] = ResultSentinel });

    // ---- hello gate ----

    [Fact]
    public async Task Hello_accepted_replies_with_ack_then_dispatches()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.Send(Request(1, "channel.hello", new JsonObject { ["nonce"] = NonceSentinel }));
        var ack = await h.Reply();
        Assert.Equal(1, ack["requestId"]!.GetValue<long>());
        Assert.True(ack["ok"]!.GetValue<bool>());
        Assert.Equal(NonceSentinel, ack["result"]!["nonce"]!.GetValue<string>());

        await h.Send(Request(2, "agent.ping", new JsonObject()));
        var reply = await h.Reply();
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Equal(2, reply["requestId"]!.GetValue<long>());
    }

    [Fact]
    public async Task Hello_rejected_replies_with_handler_code_then_closes()
    {
        await using var h = new Harness();
        h.Hello.Impl = (_, _) => new ValueTask<HelloOutcome>(HelloOutcome.Reject("PEER_MISMATCH"));
        await h.Send(Request(1, "channel.hello", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("PEER_MISMATCH", ErrorCode(reply));
        Assert.Equal(new CloseReason(CloseKind.HelloRejected, "PEER_MISMATCH"), await h.Closed());
        Assert.Null(await h.Read());
    }

    [Fact]
    public async Task First_frame_with_other_method_gets_hello_required_then_closes()
    {
        await using var h = new Harness();
        await h.Send(Request(5, "agent.ping", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("CHANNEL_HELLO_REQUIRED", ErrorCode(reply));
        Assert.Equal(5, reply["requestId"]!.GetValue<long>());
        Assert.Equal("ProtocolViolation:CHANNEL_HELLO_REQUIRED", (await h.Closed()).ToString());
        Assert.Equal(0, h.Hello.Calls);
    }

    [Fact]
    public async Task Invalid_first_frame_with_readable_id_gets_invalid_request_then_closes()
    {
        await using var h = new Harness();
        await h.Send(new JsonObject { ["requestId"] = 9, ["method"] = "Bad Method", ["payload"] = 1 });
        Assert.Equal("INVALID_REQUEST", ErrorCode(await h.Reply()));
        Assert.Equal("ProtocolViolation:INVALID_REQUEST", (await h.Closed()).ToString());
    }

    [Fact]
    public async Task Invalid_first_frame_without_readable_id_closes_without_reply()
    {
        await using var h = new Harness();
        await h.Send(new JsonObject { ["kind"] = "notification", ["method"] = "agent.ping", ["payload"] = 1 });
        Assert.Equal("ProtocolViolation:INVALID_REQUEST", (await h.Closed()).ToString());
        Assert.Null(await h.Read());
    }

    [Fact]
    public async Task Second_hello_after_success_gets_hello_required_then_closes()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(Request(2, "channel.hello", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("CHANNEL_HELLO_REQUIRED", ErrorCode(reply));
        Assert.Equal("ProtocolViolation:CHANNEL_HELLO_REQUIRED", (await h.Closed()).ToString());
        Assert.Equal(1, h.Hello.Calls);
    }

    [Fact]
    public async Task Hello_is_processed_alone_before_next_frame_is_dispatched()
    {
        await using var h = new Harness();
        var release = new TaskCompletionSource<HelloOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Hello.Impl = (_, _) => new ValueTask<HelloOutcome>(release.Task);
        var ran = 0;
        h.Registry.Register("agent.ping", (p, c) => { Interlocked.Increment(ref ran); return Ok(p, c); });
        await h.Send(Request(1, "channel.hello", new JsonObject()));
        await h.Send(Request(2, "agent.ping", new JsonObject()));
        Assert.Equal(0, Volatile.Read(ref ran));
        release.SetResult(HelloOutcome.Accept(new JsonObject()));
        Assert.Equal(1, (await h.Reply())["requestId"]!.GetValue<long>());
        Assert.Equal(2, (await h.Reply())["requestId"]!.GetValue<long>());
    }

    [Fact]
    public async Task Throwing_hello_handler_rejects_with_internal()
    {
        await using var h = new Harness();
        h.Hello.Impl = (_, _) => throw new InvalidOperationException("secret detail");
        await h.Send(Request(1, "channel.hello", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("INTERNAL", ErrorCode(reply));
        Assert.DoesNotContain("secret detail", reply.ToJsonString());
        Assert.Equal("HelloRejected:INTERNAL", (await h.Closed()).ToString());
    }

    // ---- frame errors ----

    [Fact]
    public async Task Oversize_frame_closes_with_frame_error_and_no_reply()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.SendRaw(BitConverter.GetBytes((uint)FrameCodec.MaxFrameBytes + 1));
        Assert.Equal("FrameError:FrameTooLarge", (await h.Closed()).ToString());
        h.Eof();
        Assert.Null(await h.Read());
    }

    [Fact]
    public async Task Truncated_frame_closes_with_frame_error()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.SendRaw(new byte[] { 10, 0, 0, 0, 1, 2 });
        h.Eof();
        Assert.Equal("FrameError:TruncatedFrame", (await h.Closed()).ToString());
    }

    // ---- dispatch ----

    [Fact]
    public async Task Unknown_method_gets_method_not_found_and_stays_open()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.nope", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("METHOD_NOT_FOUND", ErrorCode(reply));
        Assert.False(reply["error"]!["retryable"]!.GetValue<bool>());
        await h.Send(Request(3, "agent.ping", new JsonObject()));
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
    }

    [Theory]
    [InlineData("AGENT_BUILD_HASH_MISMATCH", false)]
    [InlineData("LOCAL_HANDSHAKE_REQUIRED", false)]
    [InlineData("DEVICE_NOT_ENROLLED", false)]
    [InlineData("SCOPE_UNSUPPORTED", false)]
    [InlineData("CONTEXT_MISMATCH", false)]
    [InlineData("SNAPSHOT_STALE", false)]
    [InlineData("IDEMPOTENCY_CONFLICT", false)]
    [InlineData("REVIT_BUSY", true)]
    public async Task Handler_throwing_channel_error_replies_with_that_code_and_retryability(string code, bool retryable)
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", (_, _) => throw new ChannelErrorException(code));
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.ping", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal(code, ErrorCode(reply));
        Assert.Equal(retryable, reply["error"]!["retryable"]!.GetValue<bool>());
        var schemas = Path.Combine(Handshake.Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        // Resolve the contract's references locally so validation never needs network access.
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in new[] { "agent-channel-reply.json", "error.json", "common.json" })
        {
            var contract = JsonSchema.FromText(File.ReadAllText(Path.Combine(schemas, name)));
            options.SchemaRegistry.Register(new Uri(baseUri, name), contract);
        }
        var schema = (JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "agent-channel-reply.json"));
        var validation = schema.Evaluate(reply, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
        Assert.Equal(new[] { "error", "ok", "requestId" }, reply.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal));
        Assert.False(reply["ok"]!.GetValue<bool>());
        Assert.Equal(2, reply["requestId"]!.GetValue<long>());
        var err = (JsonObject)reply["error"]!;
        Assert.All(err.Select(kv => kv.Key), k => Assert.Contains(k, new[] { "code", "message", "correlationId", "retryable", "fieldErrors", "details" }));
        Assert.True(Guid.TryParse(err["correlationId"]!.GetValue<string>(), out _));
        Assert.False(string.IsNullOrEmpty(err["message"]!.GetValue<string>()));
    }

    [Fact]
    public void Channel_error_rejects_codes_outside_the_allowlist()
    {
        Assert.Throws<ArgumentException>(() => new ChannelErrorException("FOO"));
        Assert.Throws<ArgumentException>(() => new ChannelErrorException("INTERNAL"));
        Assert.Equal("DEVICE_NOT_ENROLLED", new ChannelErrorException("DEVICE_NOT_ENROLLED").Code);
    }

    [Fact]
    public async Task Invalid_request_with_readable_id_after_hello_keeps_connection_open()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.Send(new JsonObject { ["requestId"] = 2, ["method"] = "agent.ping", ["payload"] = 1, ["extra"] = true });
        var reply = await h.Reply();
        Assert.Equal("INVALID_REQUEST", ErrorCode(reply));
        Assert.Equal(2, reply["requestId"]!.GetValue<long>());
        await h.Send(Request(3, "agent.ping", new JsonObject()));
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Notification_frame_after_hello_closes_connection()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(new JsonObject { ["kind"] = "notification", ["method"] = "agent.ping", ["payload"] = 1 });
        Assert.Equal("ProtocolViolation:INVALID_REQUEST", (await h.Closed()).ToString());
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(9007199254740992)]
    public async Task Out_of_range_request_id_is_not_readable(long id)
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(Request(id, "agent.ping", new JsonObject()));
        Assert.Equal("ProtocolViolation:INVALID_REQUEST", (await h.Closed()).ToString());
    }

    [Fact]
    public async Task Fractional_request_id_is_not_readable()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(new JsonObject { ["requestId"] = 1.5, ["method"] = "agent.ping", ["payload"] = 1 });
        Assert.Equal("ProtocolViolation:INVALID_REQUEST", (await h.Closed()).ToString());
    }

    [Fact]
    public async Task Method_over_200_chars_is_invalid()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(Request(2, "a." + new string('b', 199), new JsonObject()));
        Assert.Equal("INVALID_REQUEST", ErrorCode(await h.Reply()));
    }

    [Fact]
    public async Task Missing_payload_is_invalid()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(new JsonObject { ["requestId"] = 2, ["method"] = "agent.ping" });
        Assert.Equal("INVALID_REQUEST", ErrorCode(await h.Reply()));
    }

    [Fact]
    public async Task Handler_exception_gives_fixed_internal_error_without_text()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.boom", (_, _) => throw new InvalidOperationException("EXC-TEXT"));
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.boom", new JsonObject { ["x"] = PayloadSentinel }));
        var reply = await h.Reply();
        Assert.Equal("INTERNAL", ErrorCode(reply));
        var text = reply.ToJsonString();
        Assert.DoesNotContain("EXC-TEXT", text);
        Assert.DoesNotContain(PayloadSentinel, text);
        Assert.True(Guid.TryParse(reply["error"]!["correlationId"]!.GetValue<string>(), out var g));
        Assert.Equal('4', g.ToString()[14]);
    }

    [Fact]
    public async Task Error_correlation_ids_are_fresh()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.nope", new JsonObject()));
        await h.Send(Request(3, "agent.nope", new JsonObject()));
        var a = (await h.Reply())["error"]!["correlationId"]!.GetValue<string>();
        var b = (await h.Reply())["error"]!["correlationId"]!.GetValue<string>();
        Assert.NotEqual(a, b);
    }

    [Fact]
    public void Registration_above_60s_throws_and_default_is_30s()
    {
        var registry = new MethodRegistry();
        Assert.Throws<ArgumentOutOfRangeException>(() => registry.Register("agent.a", Ok, TimeSpan.FromSeconds(61)));
        registry.Register("agent.b", Ok);
        registry.Register("agent.c", Ok, TimeSpan.FromSeconds(60));
        Assert.True(registry.TryGet("agent.b", out var b));
        Assert.Equal(TimeSpan.FromSeconds(30), b.Deadline);
    }

    [Fact]
    public async Task Replies_are_written_in_completion_order()
    {
        await using var h = new Harness();
        var slow = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.slow", (_, _) => new ValueTask<JsonNode?>(slow.Task));
        h.Registry.Register("agent.fast", Ok);
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.slow", new JsonObject()));
        await h.Send(Request(3, "agent.fast", new JsonObject()));
        Assert.Equal(3, (await h.Reply())["requestId"]!.GetValue<long>());
        slow.SetResult(new JsonObject());
        Assert.Equal(2, (await h.Reply())["requestId"]!.GetValue<long>());
    }

    // ---- limits ----

    [Fact]
    public async Task The_33rd_in_flight_request_gets_backpressure_and_releasing_one_frees_a_slot()
    {
        await using var h = new Harness();
        var gates = Enumerable.Range(0, 32)
            .ToDictionary(i => (long)i + 2, _ => new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously));
        var started = 0;
        var ranExtra = 0;
        h.Registry.Register("agent.block", (p, _) =>
        {
            Interlocked.Increment(ref started);
            return new ValueTask<JsonNode?>(gates[p!["id"]!.GetValue<long>()].Task);
        });
        h.Registry.Register("agent.extra", (p, c) => { Interlocked.Increment(ref ranExtra); return Ok(p, c); });
        await h.HandshakeAsync();
        foreach (var id in gates.Keys)
        {
            await h.Send(Request(id, "agent.block", new JsonObject { ["id"] = id }));
        }
        await h.Send(Request(100, "agent.extra", new JsonObject()));
        var rejected = await h.Reply();
        Assert.Equal(100, rejected["requestId"]!.GetValue<long>());
        Assert.Equal("BACKPRESSURE", ErrorCode(rejected));
        Assert.True(rejected["error"]!["retryable"]!.GetValue<bool>());
        Assert.Equal(0, Volatile.Read(ref ranExtra));

        gates[2].SetResult(new JsonObject());
        Assert.Equal(2, (await h.Reply())["requestId"]!.GetValue<long>());
        await h.Send(Request(101, "agent.extra", new JsonObject()));
        var next = await h.Reply();
        Assert.Equal(101, next["requestId"]!.GetValue<long>());
        Assert.True(next["ok"]!.GetValue<bool>());

        foreach (var g in gates.Values) g.TrySetResult(new JsonObject());
    }

    [Fact]
    public async Task Duplicate_in_flight_id_is_rejected_without_disturbing_the_original_and_ids_can_be_reused()
    {
        await using var h = new Harness();
        var gate = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        h.Registry.Register("agent.block", (_, _) => { Interlocked.Increment(ref calls); return new ValueTask<JsonNode?>(gate.Task); });
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.block", new JsonObject()));
        await h.Send(Request(2, "agent.block", new JsonObject()));
        var dup = await h.Reply();
        Assert.Equal("DUPLICATE_REQUEST_ID", ErrorCode(dup));
        Assert.False(dup["error"]!["retryable"]!.GetValue<bool>());

        gate.SetResult(new JsonObject { ["done"] = true });
        var original = await h.Reply();
        Assert.True(original["ok"]!.GetValue<bool>());
        Assert.Equal(2, original["requestId"]!.GetValue<long>());
        Assert.Equal(1, Volatile.Read(ref calls));

        await h.Send(Request(2, "agent.block", new JsonObject()));
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
        Assert.Equal(2, Volatile.Read(ref calls));
    }

    [Fact]
    public async Task Thirty_two_concurrent_handlers_produce_one_intact_reply_each()
    {
        await using var h = new Harness();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.big", async (p, _) =>
        {
            await gate.Task;
            return new JsonObject { ["pad"] = new string('x', 20_000), ["id"] = p!["id"]!.GetValue<long>() };
        });
        await h.HandshakeAsync();
        for (long id = 2; id < 34; id++)
        {
            await h.Send(Request(id, "agent.big", new JsonObject { ["id"] = id }));
        }
        gate.SetResult();
        var seen = new HashSet<long>();
        for (var i = 0; i < 32; i++)
        {
            var reply = await h.Reply();
            var id = reply["requestId"]!.GetValue<long>();
            Assert.True(seen.Add(id));
            Assert.Equal(id, reply["result"]!["id"]!.GetValue<long>());
        }
        Assert.Equal(32, seen.Count);
    }

    // ---- deadlines ----

    [Fact]
    public async Task Hello_deadline_replies_before_the_cancelled_handler_finishes_and_shutdown_awaits_it()
    {
        await using var h = new Harness(new ChannelConnectionOptions { HelloTimeout = TimeSpan.FromMilliseconds(100) });
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = false;
        h.Hello.Impl = async (_, ct) =>
        {
            using var registration = ct.Register(() => cancelled.TrySetResult());
            await release.Task;
            finished = true;
            return HelloOutcome.Accept(new JsonObject());
        };

        try
        {
            await h.Send(Request(1, "channel.hello", new JsonObject()));
            await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var reply = await h.Reply().WaitAsync(TimeSpan.FromSeconds(2));
            Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(reply));
            Assert.True(reply["error"]!["retryable"]!.GetValue<bool>());
            Assert.False(h.Run.IsCompleted);
        }
        finally
        {
            release.TrySetResult();
        }

        Assert.Equal(CloseReason.HelloRejected("DEADLINE_EXCEEDED"), await h.Closed());
        Assert.True(finished);
        Assert.Null(await h.Read());
    }

    [Fact]
    public async Task Deadline_exceeded_replies_cancels_handler_and_drops_late_result()
    {
        await using var h = new Harness();
        var gate = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.hang", (_, ct) =>
        {
            ct.Register(() => cancelled.TrySetResult());
            return new ValueTask<JsonNode?>(gate.Task);
        }, TimeSpan.FromMilliseconds(100));
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.hang", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(reply));
        Assert.True(reply["error"]!["retryable"]!.GetValue<bool>());
        await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(5));

        gate.SetResult(new JsonObject());
        await h.Send(Request(3, "agent.ping", new JsonObject()));
        // The next frame on the wire must be the ping reply, not a second reply for id 2.
        Assert.Equal(3, (await h.Reply())["requestId"]!.GetValue<long>());
    }

    // ---- close ----

    [Fact]
    public async Task Client_eof_mid_request_cancels_the_handler_and_returns_client_eof()
    {
        await using var h = new Harness();
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.hang", async (_, ct) =>
        {
            entered.SetResult();
            try { await Task.Delay(Timeout.Infinite, ct); }
            catch (OperationCanceledException) { cancelled.SetResult(); throw; }
            return new JsonObject();
        });
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.hang", new JsonObject()));
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        h.Eof();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
        Assert.True(cancelled.Task.IsCompleted);
    }

    [Fact]
    public async Task Eof_before_hello_returns_client_eof()
    {
        await using var h = new Harness();
        h.Eof();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
    }

    [Fact]
    public async Task Outer_cancellation_returns_cancelled()
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        h.Cancel();
        Assert.Equal(CloseReason.Cancelled, await h.Closed());
    }

    [Fact]
    public async Task Writer_that_never_completes_closes_with_io_error()
    {
        var registry = new MethodRegistry();
        registry.Register("channel.x", Ok);
        var hello = new FakeHello();
        var conn = new ChannelConnection(hello, registry, new JsonLineChannelLog(new StringWriter()),
            new ChannelConnectionOptions { WriteTimeout = TimeSpan.FromMilliseconds(100) });
        // The stuck stream's single request is the hello; its ack write never completes.
        var reason = await conn.RunAsync(new StuckWriteStream(), new ConnectionContext("c"), CancellationToken.None)
            .WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(CloseReason.IoError, reason);
    }

    // ---- logging ----

    [Fact]
    public async Task Log_contains_events_but_no_nonce_payload_or_result_values()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        h.Registry.Register("agent.boom", (_, _) => throw new InvalidOperationException(PayloadSentinel));
        h.Hello.Impl = (payload, _) => new ValueTask<HelloOutcome>(HelloOutcome.Accept(new JsonObject
        {
            ["nonce"] = payload["nonce"]!.GetValue<string>(),
        }));
        await h.Send(Request(1, "channel.hello", new JsonObject { ["nonce"] = NonceSentinel, ["x"] = PayloadSentinel }));
        await h.Reply();
        await h.Send(Request(2, "agent.ping", new JsonObject { ["x"] = PayloadSentinel }));
        await h.Reply();
        await h.Send(Request(3, "agent.boom", new JsonObject { ["x"] = PayloadSentinel }));
        await h.Reply();
        await h.Send(Request(4, "evil.Method", new JsonObject { ["x"] = PayloadSentinel }));
        await h.Reply();
        await h.Send(new JsonObject { ["requestId"] = 5, ["method"] = PayloadSentinel, ["payload"] = 1 });
        await h.Reply();
        h.Eof();
        await h.Closed();

        var log = h.LogText.ToString();
        Assert.DoesNotContain(NonceSentinel, log);
        Assert.DoesNotContain(PayloadSentinel, log);
        Assert.DoesNotContain(ResultSentinel, log);
        var lines = log.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => JsonNode.Parse(l)!.AsObject()).ToList();
        Assert.Equal(
            new[] { "connection.accepted", "hello.ok", "request.error", "request.error", "request.error", "connection.closed" },
            lines.Select(l => l["event"]!.GetValue<string>()));
        Assert.All(lines, l =>
        {
            Assert.Equal("conn-1", l["connectionId"]!.GetValue<string>());
            Assert.True(DateTime.TryParse(l["ts"]!.GetValue<string>(), out _));
        });
        Assert.Equal("INTERNAL", lines[2]["code"]!.GetValue<string>());
        Assert.Equal("agent.boom", lines[2]["method"]!.GetValue<string>());
        Assert.Equal("ClientEof", lines[5]["reason"]!.GetValue<string>());
    }

    [Fact]
    public async Task Log_records_hello_rejection_code()
    {
        await using var h = new Harness();
        h.Hello.Impl = (_, _) => new ValueTask<HelloOutcome>(HelloOutcome.Reject("PEER_MISMATCH"));
        await h.Send(Request(1, "channel.hello", new JsonObject()));
        await h.Reply();
        await h.Closed();
        var log = h.LogText.ToString();
        Assert.Contains("hello.rejected", log);
        Assert.Contains("PEER_MISMATCH", log);
        Assert.Contains("HelloRejected:PEER_MISMATCH", log);
    }

    // ---- review regressions ----

    [Fact]
    public async Task Blocked_writer_never_lets_more_than_33_handlers_start_or_33_frames_queue()
    {
        var depth33 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var peak = 0;
        await using var h = new Harness(new ChannelConnectionOptions
        {
            QueueDepthObserver = d =>
            {
                int cur;
                while ((cur = Volatile.Read(ref peak)) < d && Interlocked.CompareExchange(ref peak, d, cur) != cur) { }
                if (d >= 33) depth33.TrySetResult();
            },
        });
        var started = 0;
        h.Registry.Register("agent.fast", (p, c) => { Interlocked.Increment(ref started); return Ok(p, c); });
        await h.HandshakeAsync();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.SetWriteGate(release.Task);
        for (long id = 2; id < 42; id++) await h.Send(Request(id, "agent.fast", new JsonObject()));

        await depth33.Task.WaitAsync(TimeSpan.FromSeconds(5));
        // 32 slots plus the one whose reply the writer already took (its slot is free while it is written).
        Assert.True(Volatile.Read(ref started) <= 33);
        Assert.Equal(33, Volatile.Read(ref peak));

        release.SetResult();
        for (var i = 0; i < 40; i++) await h.Reply();
        Assert.True(Volatile.Read(ref started) <= 40);
        Assert.True(Volatile.Read(ref peak) <= 33);
    }

    [Fact]
    public async Task Stale_cleanup_of_a_timed_out_request_does_not_erase_a_newer_one_with_the_same_id()
    {
        await using var h = new Harness();
        var oldGate = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var newGate = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        h.Registry.Register("agent.hang", (_, _) =>
            new ValueTask<JsonNode?>(Interlocked.Increment(ref calls) == 1 ? oldGate.Task : newGate.Task), TimeSpan.FromMilliseconds(100));
        h.Registry.Register("agent.long", (_, _) => new ValueTask<JsonNode?>(newGate.Task));
        await h.HandshakeAsync();
        await h.Send(Request(7, "agent.hang", new JsonObject()));
        Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(await h.Reply()));

        await h.Send(Request(7, "agent.long", new JsonObject()));
        oldGate.SetResult(new JsonObject()); // old handler drains late
        await h.Send(Request(7, "agent.long", new JsonObject()));
        Assert.Equal("DUPLICATE_REQUEST_ID", ErrorCode(await h.Reply()));
        newGate.SetResult(new JsonObject());
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
    }

    [Fact]
    public async Task RunAsync_waits_for_a_handler_that_keeps_running_after_cancellation()
    {
        await using var h = new Harness();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = 0;
        h.Registry.Register("agent.slowstop", async (_, ct) =>
        {
            entered.SetResult();
            try { await Task.Delay(Timeout.Infinite, ct); }
            catch (OperationCanceledException) { }
            await Task.Delay(200);
            Volatile.Write(ref finished, 1);
            return new JsonObject();
        });
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.slowstop", new JsonObject()));
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        h.Eof();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
        Assert.Equal(1, Volatile.Read(ref finished));
    }

    [Fact]
    public async Task RunAsync_waits_for_a_deadline_exceeded_handler_that_is_still_draining()
    {
        await using var h = new Harness();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = 0;
        h.Registry.Register("agent.ignore", async (_, _) =>
        {
            await release.Task; // ignores cancellation
            Volatile.Write(ref finished, 1);
            return new JsonObject();
        }, TimeSpan.FromMilliseconds(100));
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.ignore", new JsonObject()));
        Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(await h.Reply()));
        h.Eof();
        await Task.Delay(200);
        Assert.False(h.Run.IsCompleted);
        release.SetResult();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
        Assert.Equal(1, Volatile.Read(ref finished));
    }

    [Fact]
    public async Task Deadline_exceeded_handler_still_draining_keeps_counting_against_the_32_slots()
    {
        await using var h = new Harness();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.ignore", async (_, _) => { await release.Task; return new JsonObject(); }, TimeSpan.FromMilliseconds(100));
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        for (long id = 2; id < 34; id++) await h.Send(Request(id, "agent.ignore", new JsonObject()));
        for (var i = 0; i < 32; i++) Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(await h.Reply()));

        await h.Send(Request(100, "agent.ping", new JsonObject()));
        Assert.Equal("BACKPRESSURE", ErrorCode(await h.Reply()));
        release.SetResult();
    }

    [Fact]
    public async Task Null_payload_reaches_the_handler_as_null_and_null_result_is_serialized()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.echo", (p, _) => new ValueTask<JsonNode?>(p?.DeepClone()));
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.echo", null));
        var nullReply = await h.Reply();
        Assert.True(nullReply["ok"]!.GetValue<bool>());
        Assert.True(nullReply.ContainsKey("result"));
        Assert.Null(nullReply["result"]);

        await h.Send(Request(3, "agent.echo", new JsonObject()));
        var objReply = await h.Reply();
        Assert.IsType<JsonObject>(objReply["result"]);
        Assert.Empty(objReply["result"]!.AsObject());
    }

    [Fact]
    public async Task Handler_result_that_cannot_be_encoded_yields_one_internal_reply_and_connection_stays_open()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.wrap", (p, _) => new ValueTask<JsonNode?>(new JsonObject { ["w"] = p?.DeepClone() }));
        h.Registry.Register("agent.big", (_, _) => new ValueTask<JsonNode?>(new JsonObject { ["s"] = new string('x', FrameCodec.MaxFrameBytes) }));
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();

        JsonNode deep = new JsonObject();
        for (var i = 0; i < 62; i++) deep = new JsonObject { ["a"] = deep };
        await h.Send(Request(2, "agent.wrap", deep));
        var wrapped = await h.Reply();
        Assert.Equal(2, wrapped["requestId"]!.GetValue<long>());
        Assert.Equal("INTERNAL", ErrorCode(wrapped));

        await h.Send(Request(3, "agent.big", new JsonObject()));
        Assert.Equal("INTERNAL", ErrorCode(await h.Reply()));

        await h.Send(Request(4, "agent.ping", new JsonObject()));
        var ok = await h.Reply();
        Assert.Equal(4, ok["requestId"]!.GetValue<long>());
        Assert.True(ok["ok"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Id_can_be_reused_immediately_after_its_reply_is_received()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        for (var i = 0; i < 1000; i++)
        {
            await h.Send(Request(7, "agent.ping", new JsonObject()));
            var reply = await h.Reply();
            Assert.True(reply["ok"]!.GetValue<bool>(), $"iteration {i}");
        }
    }

    [Fact]
    public async Task Freed_slot_is_usable_immediately_after_a_reply_is_received()
    {
        await using var h = new Harness();
        var gates = new TaskCompletionSource[32];
        for (var i = 0; i < gates.Length; i++) gates[i] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.gated", async (p, _) =>
        {
            await gates[p!["i"]!.GetValue<int>()].Task;
            return new JsonObject();
        });
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        for (var i = 0; i < 32; i++) await h.Send(Request(100 + i, "agent.gated", new JsonObject { ["i"] = i }));
        gates[0].SetResult();
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
        for (var round = 0; round < 50; round++)
        {
            await h.Send(Request(500 + round, "agent.ping", new JsonObject()));
            var reply = await h.Reply();
            Assert.True(reply["ok"]!.GetValue<bool>(), $"round {round}");
        }
        foreach (var g in gates) g.TrySetResult();
    }

    [Theory]
    [InlineData("7")]
    [InlineData("7.0")]
    [InlineData("7e0")]
    [InlineData("70e-1")]
    public async Task Integral_request_ids_are_accepted_and_echoed_canonically(string raw)
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.SendRaw(RawFrame(System.Text.Encoding.UTF8.GetBytes(
            "{\"requestId\":" + raw + ",\"method\":\"agent.ping\",\"payload\":{}}")));
        var reply = await h.Reply();
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Equal("7", reply["requestId"]!.ToJsonString());
    }

    [Theory]
    [InlineData("7.5")]
    [InlineData("7.000001")]
    [InlineData("1e300")]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("9007199254740992")]
    public async Task Non_integral_or_out_of_range_request_ids_are_not_readable(string raw)
    {
        await using var h = new Harness();
        await h.HandshakeAsync();
        await h.SendRaw(RawFrame(System.Text.Encoding.UTF8.GetBytes(
            "{\"requestId\":" + raw + ",\"method\":\"agent.ping\",\"payload\":{}}")));
        Assert.Equal(CloseReason.ProtocolViolation("INVALID_REQUEST"), await h.Closed());
    }

    // ---- structural guarantees: one exception boundary ----

    private sealed class ThrowAt(string point) : IChannelFaults
    {
        public void Hit(string p)
        {
            if (p == point) throw new InvalidOperationException("injected " + point);
        }
    }

    private static byte[] RawJson(string json) => RawFrame(System.Text.Encoding.UTF8.GetBytes(json));

    [Fact]
    public async Task Lone_surrogate_in_method_before_hello_gets_invalid_request_then_closes()
    {
        await using var h = new Harness();
        await h.SendRaw(RawJson("{\"requestId\":3,\"method\":\"agent.\\uD800\",\"payload\":{}}"));
        Assert.Equal("INVALID_REQUEST", ErrorCode(await h.Reply()));
        Assert.Equal(CloseReason.ProtocolViolation("INVALID_REQUEST"), await h.Closed());
    }

    [Fact]
    public async Task Lone_surrogate_in_method_after_hello_gets_invalid_request_and_stays_open()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.SendRaw(RawJson("{\"requestId\":3,\"method\":\"agent.\\uD800\",\"payload\":{}}"));
        var reply = await h.Reply();
        Assert.Equal("INVALID_REQUEST", ErrorCode(reply));
        Assert.Equal(3, reply["requestId"]!.GetValue<long>());
        await h.Send(Request(4, "agent.ping", new JsonObject()));
        Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
    }

    [Theory]
    [InlineData("parse")]
    [InlineData("dispatch")]
    [InlineData("handler-start")]
    [InlineData("monitor")]
    [InlineData("encode")]
    [InlineData("write")]
    public async Task Injected_fault_never_throws_and_every_request_gets_one_reply_or_a_close(string point)
    {
        await using var h = new Harness(new ChannelConnectionOptions { Faults = new ThrowAt(point) });
        var started = 0;
        var finished = 0;
        h.Registry.Register("agent.ping", async (_, _) =>
        {
            Interlocked.Increment(ref started);
            await Task.Yield();
            Interlocked.Increment(ref finished);
            return new JsonObject();
        });
        // Hello (the fault may hit before hello) and then a request (the fault may hit after hello).
        await h.Send(Request(1, "channel.hello", new JsonObject()));
        await h.Send(Request(2, "agent.ping", new JsonObject()));
        var frames = new List<JsonObject>();
        while (frames.Count < 2 && await h.Read() is { } f) frames.Add(f);
        h.Eof();
        var reason = await h.Closed(); // returns, does not throw
        Assert.NotNull(reason.ToString());
        Assert.Equal(started, finished);
        while (await h.Read() is { } rest) frames.Add(rest);
        Assert.All(frames.GroupBy(f => f["requestId"]!.ToJsonString()), g => Assert.Single(g));
        foreach (var f in frames.Where(f => !f["ok"]!.GetValue<bool>()))
        {
            Assert.DoesNotContain("injected", f.ToJsonString());
        }
    }

    [Fact]
    public async Task Post_hello_faults_reply_internal_for_the_request_and_keep_the_connection_open()
    {
        foreach (var point in new[] { "handler-start", "monitor" })
        {
            var armed = false;
            await using var h = new Harness(new ChannelConnectionOptions { Faults = new ArmedFault(point, () => Volatile.Read(ref armed)) });
            h.Registry.Register("agent.ping", Ok);
            await h.HandshakeAsync();
            Volatile.Write(ref armed, true);
            await h.Send(Request(2, "agent.ping", new JsonObject()));
            Assert.Equal("INTERNAL", ErrorCode(await h.Reply()));
            Volatile.Write(ref armed, false);
            await h.Send(Request(3, "agent.ping", new JsonObject()));
            Assert.True((await h.Reply())["ok"]!.GetValue<bool>());
        }
    }

    private sealed class ArmedFault(string point, Func<bool> armed) : IChannelFaults
    {
        public void Hit(string p)
        {
            if (p == point && armed()) throw new InvalidOperationException("injected " + p);
        }
    }

    [Fact]
    public async Task Throwing_cancellation_callback_at_deadline_still_sends_one_deadline_exceeded()
    {
        await using var h = new Harness();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Registry.Register("agent.stuck", async (_, c) =>
        {
            c.Register(() => throw new InvalidOperationException("callback boom"));
            await release.Task;
            return new JsonObject();
        }, TimeSpan.FromMilliseconds(100));
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.stuck", new JsonObject()));
        var reply = await h.Reply();
        Assert.Equal("DEADLINE_EXCEEDED", ErrorCode(reply));
        Assert.Equal(2, reply["requestId"]!.GetValue<long>());
        release.SetResult();
        h.Eof();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
        Assert.Contains("request.cancel_failed", h.LogText.ToString());
        Assert.Null(await h.Read());
    }

    [Fact]
    public async Task Throwing_cancellation_callback_at_client_eof_still_awaits_the_handler()
    {
        await using var h = new Harness();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finished = 0;
        h.Registry.Register("agent.stuck", async (_, c) =>
        {
            c.Register(() => throw new InvalidOperationException("callback boom"));
            started.SetResult();
            await release.Task;
            Volatile.Write(ref finished, 1);
            return new JsonObject();
        });
        await h.HandshakeAsync();
        await h.Send(Request(2, "agent.stuck", new JsonObject()));
        await started.Task;
        h.Eof();
        var run = h.Run;
        await Task.Delay(100);
        Assert.False(run.IsCompleted); // still waiting for the running handler
        release.SetResult();
        Assert.Equal(CloseReason.ClientEof, await h.Closed());
        Assert.Equal(1, Volatile.Read(ref finished));
    }

    [Theory]
    [InlineData("7", 7L)]
    [InlineData("7.0000000000000000000000000000", 7L)]
    [InlineData("700000000000000000000e-20", 7L)]
    [InlineData("7e0", 7L)]
    [InlineData("70e-1", 7L)]
    [InlineData("9007199254740991.000", 9007199254740991L)]
    [InlineData("9007199254740992", null)]
    [InlineData("7.5", null)]
    [InlineData("7.0000000000000000000000000001", null)]
    [InlineData("1e999999999999", null)]
    [InlineData("1e-999999999999", null)]
    [InlineData("0.0", null)]
    [InlineData("-7", null)]
    public void ParseIntegral_is_exact_without_token_length_limits(string raw, long? expected)
    {
        Assert.Equal(expected, ChannelConnection.ParseIntegral(raw));
    }

    [Fact]
    public async Task Long_trailing_zero_request_id_is_accepted_over_the_wire()
    {
        await using var h = new Harness();
        h.Registry.Register("agent.ping", Ok);
        await h.HandshakeAsync();
        await h.SendRaw(RawJson("{\"requestId\":7.0000000000000000000000000000,\"method\":\"agent.ping\",\"payload\":{}}"));
        var reply = await h.Reply();
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Equal("7", reply["requestId"]!.ToJsonString());
    }
}
