using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Tests.Work;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class AdapterTakeWorkMethodTests
{
    private static readonly Guid SessionA = new(1, 0, 0, new byte[8]);
    private static readonly Guid SessionB = new(2, 0, 0, new byte[8]);

    private static AdapterSession S(Guid id) =>
        new(id, 100, 2025, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch);

    private static (MethodRegistry Methods, AdapterWorkQueue Queue) Setup()
    {
        var sessions = new AdapterSessionRegistry();
        sessions.TryAdd("A", S(SessionA));
        sessions.TryAdd("B", S(SessionB));
        var queue = new AdapterWorkQueue();
        var methods = new MethodRegistry();
        AdapterTakeWorkMethod.Register(methods, sessions, queue);
        return (methods, queue);
    }

    private static async Task<JsonNode?> Call(MethodRegistry m, string conn, JsonNode? payload)
    {
        Assert.True(m.TryGet(AdapterTakeWorkMethod.Name, out var r));
        return await r.Handler(payload, new ConnectionContext(conn), CancellationToken.None);
    }

    [Fact]
    public async Task Empty_session_gets_null_work()
    {
        var (m, _) = Setup();
        var r = Assert.IsType<JsonObject>(await Call(m, "A", new JsonObject()));
        Assert.True(r.ContainsKey("work"));
        Assert.Null(r["work"]);
    }

    [Fact]
    public async Task Queued_item_is_returned_once()
    {
        var (m, q) = Setup();
        var item = AdapterWorkQueueTests.Item();
        q.TryEnqueue("A", item);
        var r = Assert.IsType<JsonObject>(await Call(m, "A", new JsonObject()));
        Assert.Equal(item.WorkId.ToString("D"), r["work"]!["workId"]!.GetValue<string>());
        Assert.Null((await Call(m, "A", new JsonObject()))!["work"]);
    }

    [Fact]
    public async Task Concurrent_calls_give_item_to_exactly_one()
    {
        var (m, q) = Setup();
        q.TryEnqueue("A", AdapterWorkQueueTests.Item());
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => Call(m, "A", new JsonObject()))));
        Assert.Single(results, r => r!["work"] is not null);
    }

    [Fact]
    public async Task Connection_never_gets_other_sessions_work()
    {
        var (m, q) = Setup();
        q.TryEnqueue("B", AdapterWorkQueueTests.Item());
        Assert.Null((await Call(m, "A", new JsonObject()))!["work"]);
        Assert.NotNull((await Call(m, "B", new JsonObject()))!["work"]);
    }

    [Fact]
    public async Task Payload_must_be_empty_object_and_cannot_choose_session()
    {
        var (m, q) = Setup();
        q.TryEnqueue("B", AdapterWorkQueueTests.Item());
        foreach (var bad in new JsonNode?[] { null, new JsonArray(), JsonValue.Create(1), new JsonObject { ["sessionId"] = SessionB.ToString() } })
            await Assert.ThrowsAsync<InvalidPayloadException>(async () => await Call(m, "A", bad));
        Assert.True(q.HasWork("B"));
    }

    [Fact]
    public async Task Unknown_connection_is_invalid()
    {
        var (m, _) = Setup();
        await Assert.ThrowsAsync<InvalidPayloadException>(async () => await Call(m, "zzz", new JsonObject()));
    }

    [Fact]
    public void Registered_on_addin_registry()
    {
        Assert.True(Program.BuildAddinRegistry(new AdapterSessionRegistry()).TryGet(AdapterTakeWorkMethod.Name, out _));
    }

    [Fact]
    public void Disconnect_removes_notifier_fails_item_once_and_removes_session()
    {
        var sessions = new AdapterSessionRegistry();
        sessions.TryAdd("A", S(SessionA));
        var queue = new AdapterWorkQueue();
        var notifier = new AdapterNotifier();
        var ctx = new ConnectionContext("A") { TryPushFrame = _ => true };
        notifier.Register(ctx, SessionA);
        var item = AdapterWorkQueueTests.Item();
        queue.TryEnqueue("A", item);
        var failed = new List<Guid>();
        queue.OnWorkFailed += failed.Add;

        AdapterDisconnect.Handle("A", sessions, notifier, queue);
        AdapterDisconnect.Handle("A", sessions, notifier, queue);

        Assert.Equal(new[] { item.WorkId }, failed);
        Assert.False(notifier.TryNotify(SessionA));
        Assert.Equal(0, sessions.Count);
    }

    [Fact]
    public void Reconnect_with_same_session_id_gets_fresh_queue_and_stale_connection_is_refused()
    {
        var sessions = new AdapterSessionRegistry();
        var queue = new AdapterWorkQueue();
        var notifier = new AdapterNotifier();
        sessions.TryAdd("A", S(SessionA));
        Assert.True(queue.TryEnqueue("A", AdapterWorkQueueTests.Item()));
        AdapterDisconnect.Handle("A", sessions, notifier, queue);

        // Same Revit process reconnects with the same sessionId on a new connection id.
        Assert.True(sessions.TryAdd("A2", S(SessionA)));
        Assert.True(sessions.TryGetConnectionId(SessionA, out var current));
        Assert.Equal("A2", current);
        Assert.True(queue.TryEnqueue(current, AdapterWorkQueueTests.Item()));
        Assert.False(queue.TryEnqueue("A", AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public void Empty_session_disconnect_then_reconnect_still_accepts_work()
    {
        var sessions = new AdapterSessionRegistry();
        var queue = new AdapterWorkQueue();
        var notifier = new AdapterNotifier();
        sessions.TryAdd("A", S(SessionA));
        AdapterDisconnect.Handle("A", sessions, notifier, queue);
        sessions.TryAdd("A2", S(SessionA));
        Assert.True(queue.TryEnqueue("A2", AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Notification_goes_only_to_target_connection_and_never_interleaves_with_a_reply()
    {
        var sessions = new AdapterSessionRegistry();
        var notifier = new AdapterNotifier();
        var gate = new TaskCompletionSource();
        var prefixWritten = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var methods = new MethodRegistry();
        methods.Register("test.slow", async (_, _) => { await gate.Task; return new JsonObject { ["big"] = new string('x', 200_000) }; });
        var hello = new AdapterHelloHandler(new FixedHash(), new AnyPeer(), sessions, notifier: notifier);
        var conn = new ChannelConnection(hello, methods, new JsonLineChannelLog(new StringWriter()));
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));

        async Task<(Stream Client, Task Run)> Connect(string id, Guid sid)
        {
            var c2s = new AnonymousPipeServerStream(PipeDirection.Out);
            var c2sR = new AnonymousPipeClientStream(PipeDirection.In, c2s.ClientSafePipeHandle);
            var s2c = new AnonymousPipeServerStream(PipeDirection.Out);
            var s2cR = new AnonymousPipeClientStream(PipeDirection.In, s2c.ClientSafePipeHandle);
            var server = new Duplex(c2sR, id == "A" ? new GatedWriteStream(s2c, prefixWritten, release) : s2c);
        var client = new Duplex(s2cR, c2s);
            var run = Task.Run(() => conn.RunAsync(server, new ConnectionContext(id, 4321), cts.Token));
            var h = JsonNode.Parse(File.ReadAllText(Path.Combine(Tests.Handshake.Fixtures.ContractsDir, "examples", "addin-channel-hello.json")))!.AsObject();
            h["sessionId"] = sid.ToString("D");
            await FrameCodec.WriteAsync(client, new JsonObject { ["requestId"] = 1, ["method"] = "channel.hello", ["payload"] = h }, cts.Token);
            Assert.True((await FrameCodec.ReadAsync(client, cts.Token))!["ok"]!.GetValue<bool>());
            return (client, run);
        }

        var (a, runA) = await Connect("A", SessionA);
        var (b, runB) = await Connect("B", SessionB);

        await FrameCodec.WriteAsync(a, new JsonObject { ["requestId"] = 2, ["method"] = "test.slow", ["payload"] = new JsonObject() }, cts.Token);
        gate.SetResult();
        // The writer emits a frame prefix, signals, then blocks on the gate: the reply is provably mid-frame.
        await prefixWritten.Task.WaitAsync(cts.Token);
        Assert.True(notifier.TryNotify(SessionA));
        release.SetResult();

        var frames = new[] { (await FrameCodec.ReadAsync(a, cts.Token))!, (await FrameCodec.ReadAsync(a, cts.Token))! };
        Assert.Single(frames, f => f["kind"]?.GetValue<string>() == "notification" && f["type"]!.GetValue<string>() == "adapter.workAvailable" && f["payload"] is JsonObject { Count: 0 });
        Assert.Single(frames, f => f["requestId"]?.GetValue<long>() == 2 && f["ok"]!.GetValue<bool>());

        // B received nothing: its next frame is the reply to a ping-like unknown call, not a notification.
        await FrameCodec.WriteAsync(b, new JsonObject { ["requestId"] = 5, ["method"] = "test.slow", ["payload"] = new JsonObject() }, cts.Token);
        var bf = (await FrameCodec.ReadAsync(b, cts.Token))!;
        Assert.Equal(5, bf["requestId"]!.GetValue<long>());

        Assert.False(notifier.TryNotify(Guid.NewGuid()));
        cts.Cancel();
        try { await Task.WhenAll(runA, runB); } catch (OperationCanceledException) { }
    }

    /// <summary>Writes the first frame in two parts: a prefix, then (after the gate opens) the rest. Later writes pass through.</summary>
    private sealed class GatedWriteStream(Stream inner, TaskCompletionSource prefixWritten, TaskCompletionSource release) : Stream
    {
        private int _gated;
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => inner.Flush();
        public override Task FlushAsync(CancellationToken ct) => inner.FlushAsync(ct);
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => WriteAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();
        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            // The hello reply is small; gate only the big reply frame (more than 1000 bytes), once.
            if (buffer.Length > 1000 && Interlocked.Exchange(ref _gated, 1) == 0)
            {
                await inner.WriteAsync(buffer[..8], ct);
                await inner.FlushAsync(ct);
                prefixWritten.SetResult();
                await release.Task.WaitAsync(ct);
                await inner.WriteAsync(buffer[8..], ct);
                return;
            }
            await inner.WriteAsync(buffer, ct);
        }
    }

    private sealed class FixedHash : IBuildHashProvider
    {
        public string BuildHash => Tests.Handshake.Fixtures.ExpectedHash;
    }

    private sealed class AnyPeer : IPeerProcessCheck
    {
        public bool Matches(int claimedPid, ConnectionContext ctx) => true;
    }

    private sealed class Duplex(Stream read, Stream write) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => write.Flush();
        public override Task FlushAsync(CancellationToken ct) => write.FlushAsync(ct);
        public override int Read(byte[] buffer, int offset, int count) => read.Read(buffer, offset, count);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => read.ReadAsync(buffer, ct);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => write.Write(buffer, offset, count);
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default) => write.WriteAsync(buffer, ct);
    }
}
