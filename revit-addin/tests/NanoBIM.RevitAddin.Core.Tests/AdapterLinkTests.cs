using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Text;
using System.Text.Json.Nodes;
using Json.Schema;
using Microsoft.Extensions.Time.Testing;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Identity;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class AdapterLinkTests : IAsyncDisposable
{
    private const string Sid = "S-1-5-21-1-2-3-1001";
    private static readonly string Hash = new('a', 64);
    private static readonly TimeSpan Real = TimeSpan.FromSeconds(5);

    private readonly string _pipe = "nb-link-" + Guid.NewGuid().ToString("N");
    private readonly FakeTimeProvider _time = new();
    private readonly MemoryLog _log = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly ConcurrentQueue<JsonObject> _hellos = new();
    private readonly ConcurrentQueue<long> _pings = new();
    private Task? _server;
    private Task? _run;
    private int _accepted;
    private int _listening;

    public async ValueTask DisposeAsync()
    {
        await _cts.CancelAsync();
        if (_run is not null) await _run.WaitAsync(Real);
        if (_server is not null)
        {
            try { await _server.WaitAsync(Real); } catch (OperationCanceledException) { }
        }
        _cts.Dispose();
    }

    private sealed class MemoryLog : IAdapterLog
    {
        public ConcurrentQueue<string> Lines { get; } = new();
        public void Write(string level, string eventName, string? detail = null) => Lines.Enqueue($"{level}|{eventName}|{detail}");
        public string All => string.Join("\n", Lines);
    }

    private sealed class MapConnector(string pipe, Func<int, bool>? failFirst = null, Action<string>? seen = null) : IPipeConnector
    {
        private int _calls;
        public int Calls => _calls;
        public Task<Stream> ConnectAsync(string name, CancellationToken ct)
        {
            seen?.Invoke(name);
            var n = Interlocked.Increment(ref _calls);
            if (failFirst?.Invoke(n) == true) throw new IOException("refused");
            return new NamedPipeConnector().ConnectAsync(pipe, ct);
        }
    }

    private sealed class BlockingConnector : IPipeConnector
    {
        public Task<Stream> ConnectAsync(string name, CancellationToken ct) =>
            Task.Delay(Timeout.Infinite, ct).ContinueWith<Stream>(_ => throw new InvalidOperationException(), TaskScheduler.Default);
    }

    private AdapterLink NewLink(IPipeConnector? connector = null, IAdapterLog? log = null) =>
        new(AdapterIdentity.Create("2025", "25.0.2.419", 4242, Guid.NewGuid(), Hash),
            () => Sid, connector ?? new MapConnector(_pipe), _time, log ?? _log,
            new AdapterLinkOptions { Jitter = () => 1.0 });

    private void Start(AdapterLink link) => _run = link.RunAsync(_cts.Token);

    /// <summary>Serves connections one at a time; the handler gets the 1-based attempt number.</summary>
    private void Serve(Func<Stream, int, CancellationToken, Task> handler)
    {
        var ct = _cts.Token;
        _server = Task.Run(async () =>
        {
            while (!ct.IsCancellationRequested)
            {
                await using var s = new NamedPipeServerStream(_pipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
                Interlocked.Increment(ref _listening);
                await s.WaitForConnectionAsync(ct);
                var n = Interlocked.Increment(ref _accepted);
                try { await handler(s, n, ct); }
                catch (Exception e) when (e is IOException or FrameException or ObjectDisposedException) { }
            }
        });
    }

    private async Task<JsonObject> ReadHello(Stream s, CancellationToken ct)
    {
        var req = (await FrameCodec.ReadAsync(s, ct))!;
        Assert.Equal(1, (int)req["requestId"]!);
        Assert.Equal("channel.hello", (string)req["method"]!);
        _hellos.Enqueue((JsonObject)req["payload"]!);
        return req;
    }

    private static JsonObject Ack(string nonce) => new()
    {
        ["requestId"] = 1,
        ["ok"] = true,
        ["result"] = new JsonObject
        {
            ["bridgeVersion"] = 1,
            ["nonce"] = nonce,
            ["agentBuildHash"] = new string('b', 64),
            ["capabilities"] = new JsonArray(),
            ["acceptedAt"] = "2026-11-02T00:00:00Z",
        },
    };

    private static JsonObject Notification() => new() { ["kind"] = "notification", ["event"] = "x", ["payload"] = new JsonObject() };

    private async Task AckHello(Stream s, CancellationToken ct, string? nonceOverride = null)
    {
        var req = await ReadHello(s, ct);
        await FrameCodec.WriteAsync(s, Ack(nonceOverride ?? (string)req["payload"]!["nonce"]!), ct);
    }

    private static async Task HoldOpen(Stream s, CancellationToken ct)
    {
        var buf = new byte[1];
        while (await s.ReadAsync(buf, ct) > 0) { }
    }

    private async Task ServePings(Stream s, CancellationToken ct, bool reply = true)
    {
        while (await FrameCodec.ReadAsync(s, ct) is { } req)
        {
            Assert.Equal("agent.ping", (string)req["method"]!);
            Assert.Empty((JsonObject)req["payload"]!);
            _pings.Enqueue((long)req["requestId"]!);
            if (reply)
            {
                await FrameCodec.WriteAsync(s, new JsonObject { ["requestId"] = req["requestId"]!.DeepClone(), ["ok"] = true, ["result"] = new JsonObject() }, ct);
            }
        }
    }

    private static async Task Until(Func<bool> cond)
    {
        var deadline = DateTime.UtcNow + Real;
        while (!cond())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException("condition not met");
            await Task.Delay(5);
        }
    }

    private static Task Settle() => Task.Delay(100);

    /// <summary>
    /// On Unix a client that connects while the previous server instance is still being disposed gets a dead
    /// connection, which costs a second backoff. Wait for the next instance before advancing time to reconnect.
    /// </summary>
    private Task ServerListening(int instance) => Until(() => Volatile.Read(ref _listening) >= instance);

    private async Task WaitBackingOff(AdapterLink l, long disconnects) =>
        await Until(() => l.State == AdapterLinkState.BackingOff && l.DisconnectCount >= disconnects);

    [Fact]
    public async Task Hello_payload_matches_schema_nonces_differ_and_log_has_no_nonce()
    {
        string? seenPipe = null;
        var logPath = Path.Combine(Path.GetTempPath(), "nb-link-" + Guid.NewGuid().ToString("N"), "revit-addin.log");
        var link = NewLink(new MapConnector(_pipe, seen: n => seenPipe = n), new FileAdapterLog(logPath));
        Serve(async (s, n, ct) => await AckHello(s, ct));
        Start(link);
        await Until(() => link.ConnectedCount >= 1);
        await WaitBackingOff(link, 1);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.ConnectedCount >= 2);

        Assert.Equal(PipeNames.AddinPipeShortName(Sid), seenPipe);
        var logText = File.ReadAllText(logPath);
        Directory.Delete(Path.GetDirectoryName(logPath)!, recursive: true);
        var hellos = _hellos.ToArray();
        Assert.NotEqual((string)hellos[0]["nonce"]!, (string)hellos[1]["nonce"]!);
        var schema = JsonSchema.FromText(File.ReadAllText(FindSchema()));
        foreach (var h in hellos)
        {
            var result = schema.Evaluate(h, new EvaluationOptions { OutputFormat = OutputFormat.List });
            Assert.True(result.IsValid);
            Assert.Equal(8, h.Count);
            Assert.DoesNotContain((string)h["nonce"]!, logText, StringComparison.Ordinal);
        }
        Assert.Contains("link.connected", logText);
    }

    private static string FindSchema()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var p = Path.Combine(dir.FullName, "docs", "prd", "contracts", "schemas", "addin-channel-hello.json");
            if (File.Exists(p)) return p;
            dir = dir.Parent;
        }
        throw new FileNotFoundException("addin-channel-hello.json");
    }

    [Fact]
    public async Task Requests_share_the_session_stream_and_an_error_reply_reconnects_with_hello_hook()
    {
        var link = NewLink();
        var hooks = 0;
        link.HelloOk += () => Interlocked.Increment(ref hooks);
        var methods = new ConcurrentQueue<string>();
        Serve(async (s, n, ct) =>
        {
            await AckHello(s, ct);
            var req = (await FrameCodec.ReadAsync(s, ct))!;
            methods.Enqueue((string)req["method"]!);
            if (n == 1)
            {
                await FrameCodec.WriteAsync(s, new JsonObject { ["requestId"] = req["requestId"]!.DeepClone(), ["ok"] = false, ["error"] = new JsonObject { ["code"] = "BAD", ["message"] = "x" } }, ct);
            }
            else
            {
                await FrameCodec.WriteAsync(s, new JsonObject { ["requestId"] = req["requestId"]!.DeepClone(), ["ok"] = true, ["result"] = new JsonObject() }, ct);
            }
            await HoldOpen(s, ct);
        });
        Start(link);
        await Until(() => hooks == 1);
        var failed = link.SendRequestAsync("adapter.documents", new JsonObject { ["documents"] = new JsonArray() });
        await Assert.ThrowsAsync<AdapterProtocolException>(() => failed);
        await WaitBackingOff(link, 1);
        try { _ = link.SendRequestAsync("adapter.documents", new JsonObject()); Assert.Fail("expected throw"); } catch (InvalidOperationException) { }
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => hooks == 2);
        var ok = await link.SendRequestAsync("adapter.documents", new JsonObject { ["documents"] = new JsonArray() });
        Assert.True((bool)ok["ok"]!);
        Assert.Equal(new[] { "adapter.documents", "adapter.documents" }, methods.ToArray());
    }

    [Fact]
    public async Task Wrong_nonce_reconnects_after_one_second_then_succeeds()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            if (n == 1) { await AckHello(s, ct, new string('0', 64)); await HoldOpen(s, ct); }
            else { await AckHello(s, ct); await HoldOpen(s, ct); }
        });
        Start(link);
        await WaitBackingOff(link, 1);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromMilliseconds(999));
        await Settle();
        Assert.Equal(1, link.ConnectAttempts);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await Until(() => link.State == AdapterLinkState.Connected && link.ConnectedCount == 1);
        Assert.Equal(2, _hellos.Count);
        Assert.Contains("warn|link.disconnected|AdapterProtocolException", _log.Lines);
    }

    [Fact]
    public async Task Rejection_reconnects_and_logs_only_the_code()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            if (n == 1)
            {
                await ReadHello(s, ct);
                await FrameCodec.WriteAsync(s, new JsonObject
                {
                    ["requestId"] = 1,
                    ["ok"] = false,
                    ["error"] = new JsonObject { ["code"] = "HELLO_INVALID", ["message"] = "bad" },
                }, ct);
                await HoldOpen(s, ct);
            }
            else { await AckHello(s, ct); await HoldOpen(s, ct); }
        });
        Start(link);
        await WaitBackingOff(link, 1);
        Assert.Contains("warn|link.hello_rejected|HELLO_INVALID", _log.Lines);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.ConnectedCount == 1);
    }

    [Theory]
    [InlineData("close")]
    [InlineData("garbage")]
    [InlineData("oversize")]
    public async Task Bad_server_behaviour_reconnects(string mode)
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            if (n == 1)
            {
                await ReadHello(s, ct);
                if (mode == "garbage")
                {
                    var body = Encoding.UTF8.GetBytes("not json");
                    var buf = new byte[4 + body.Length];
                    BinaryPrimitives.WriteUInt32LittleEndian(buf, (uint)body.Length);
                    body.CopyTo(buf, 4);
                    await s.WriteAsync(buf, ct);
                    await s.FlushAsync(ct);
                }
                else if (mode == "oversize")
                {
                    var buf = new byte[4];
                    BinaryPrimitives.WriteUInt32LittleEndian(buf, (uint)FrameCodec.MaxFrameBytes + 1);
                    await s.WriteAsync(buf, ct);
                    await s.FlushAsync(ct);
                }
                if (mode != "close") await HoldOpen(s, ct);
            }
            else { await AckHello(s, ct); await HoldOpen(s, ct); }
        });
        Start(link);
        await WaitBackingOff(link, 1);
        Assert.Equal(0, link.ConnectedCount);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.ConnectedCount == 1);
    }

    [Fact]
    public async Task Backoff_doubles_to_cap_and_resets_after_a_good_hello()
    {
        var connector = new MapConnector(_pipe, failFirst: n => n <= 7);
        var link = NewLink(connector);
        Serve(async (s, n, ct) => { await AckHello(s, ct); });
        Start(link);
        long expectedAttempts = 1;
        foreach (var seconds in new[] { 1, 2, 4, 8, 16, 30, 30 })
        {
            await WaitBackingOff(link, expectedAttempts);
            Assert.Equal(expectedAttempts, link.ConnectAttempts);
            _time.Advance(TimeSpan.FromSeconds(seconds) - TimeSpan.FromMilliseconds(1));
            await Settle();
            Assert.Equal(expectedAttempts, link.ConnectAttempts);
            _time.Advance(TimeSpan.FromMilliseconds(1));
            expectedAttempts++;
            await Until(() => link.ConnectAttempts == expectedAttempts);
        }
        // attempt 8 succeeded, the server then closes: next delay is 1 s again
        await Until(() => link.ConnectedCount == 1);
        await WaitBackingOff(link, 8);
        _time.Advance(TimeSpan.FromMilliseconds(999));
        await Settle();
        Assert.Equal(8, link.ConnectAttempts);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await Until(() => link.ConnectAttempts == 9);
    }

    [Fact]
    public async Task Ping_cadence_is_thirty_seconds_with_increasing_ids_and_notifications_are_ignored()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            await FrameCodec.WriteAsync(s, Notification(), ct);
            await AckHello(s, ct);
            await FrameCodec.WriteAsync(s, Notification(), ct);
            await ServePings(s, ct);
        });
        Start(link);
        await Until(() => link.State == AdapterLinkState.Connected);
        _time.Advance(TimeSpan.FromMilliseconds(29_999));
        await Settle();
        Assert.Empty(_pings);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await Until(() => link.PingRoundTrips == 1);
        _time.Advance(TimeSpan.FromSeconds(29));
        await Settle();
        Assert.Single(_pings);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.PingRoundTrips == 2);
        var ids = _pings.ToArray();
        Assert.Equal(2, ids.Length);
        Assert.True(ids[1] > ids[0]);
        Assert.Equal(0, link.DisconnectCount);
    }

    [Fact]
    public async Task Notifications_raise_the_event_and_do_not_break_reply_matching()
    {
        var link = NewLink();
        var types = new ConcurrentQueue<string>();
        link.NotificationReceived += t => types.Enqueue(t);
        Serve(async (s, n, ct) =>
        {
            await AckHello(s, ct);
            var req = (await FrameCodec.ReadAsync(s, ct))!;
            Assert.Equal("adapter.takeWork", (string)req["method"]!);
            await FrameCodec.WriteAsync(s, new JsonObject { ["kind"] = "notification", ["type"] = "adapter.workAvailable", ["payload"] = new JsonObject() }, ct);
            await FrameCodec.WriteAsync(s, new JsonObject { ["kind"] = "notification", ["type"] = "weird.type", ["payload"] = new JsonObject() }, ct);
            await FrameCodec.WriteAsync(s, new JsonObject { ["requestId"] = req["requestId"]!.DeepClone(), ["ok"] = true, ["result"] = new JsonObject { ["work"] = null } }, ct);
            await HoldOpen(s, ct);
        });
        Start(link);
        await Until(() => link.State == AdapterLinkState.Connected);
        var reply = await link.SendRequestAsync("adapter.takeWork", new JsonObject()).WaitAsync(Real);
        Assert.True((bool)reply["ok"]!);
        await Until(() => types.Count == 2);
        Assert.Equal(new[] { "adapter.workAvailable", "weird.type" }, types.ToArray());
        Assert.Equal(0, link.DisconnectCount);
    }

    [Fact]
    public async Task A_dropped_notification_is_covered_by_the_next_ping_tick()
    {
        var link = NewLink();
        var sink = new CollectSink();
        _ = new NanoBIM.RevitAddin.Core.Work.WorkPoller(link, link, sink, _log);
        var takes = 0;
        Serve(async (s, n, ct) =>
        {
            await AckHello(s, ct);
            // First take (after hello): empty. The workAvailable notification for the queued work is never sent.
            while (await FrameCodec.ReadAsync(s, ct) is { } req)
            {
                var method = (string)req["method"]!;
                JsonObject result = new();
                if (method == "adapter.takeWork")
                {
                    result = Interlocked.Increment(ref takes) == 1
                        ? new JsonObject { ["work"] = null }
                        : new JsonObject { ["work"] = new JsonObject
                        {
                            ["workId"] = "00000000-0000-4000-8000-0000000000c1",
                            ["kind"] = "snapshot.read",
                            ["documentKey"] = "K",
                            ["epoch"] = 0,
                            ["scope"] = new JsonObject { ["kind"] = "ACTIVE_VIEW", ["elementRefs"] = new JsonArray(), ["includeLinks"] = false, ["scopeHash"] = new string('a', 64) },
                            ["fields"] = new JsonArray("p"),
                            ["limits"] = new JsonObject { ["maxElements"] = 10000, ["maxBytes"] = 33554432 },
                        } };
                }
                await FrameCodec.WriteAsync(s, new JsonObject { ["requestId"] = req["requestId"]!.DeepClone(), ["ok"] = true, ["result"] = result }, ct);
            }
        });
        Start(link);
        await Until(() => Volatile.Read(ref takes) == 1);
        _time.Advance(TimeSpan.FromSeconds(30));
        await Until(() => sink.Count == 1);
        Assert.Equal(2, Volatile.Read(ref takes));
    }

    private sealed class CollectSink : NanoBIM.RevitAddin.Core.Work.IWorkSink
    {
        private int _count;
        public int Count => Volatile.Read(ref _count);
        public void Accept(NanoBIM.RevitAddin.Core.Work.WorkItem work) => Interlocked.Increment(ref _count);
    }

    [Fact]
    public async Task Unanswered_ping_reconnects_after_reply_timeout()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            await AckHello(s, ct);
            await ServePings(s, ct, reply: n > 1);
        });
        Start(link);
        await Until(() => link.State == AdapterLinkState.Connected);
        _time.Advance(TimeSpan.FromSeconds(30));
        await Until(() => !_pings.IsEmpty);
        _time.Advance(TimeSpan.FromSeconds(9));
        await Settle();
        Assert.Equal(0, link.DisconnectCount);
        _time.Advance(TimeSpan.FromSeconds(1));
        await WaitBackingOff(link, 1);
        Assert.Contains("TimeoutException", _log.All);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.ConnectedCount == 2);
    }

    [Fact]
    public async Task Unanswered_hello_reconnects_after_reply_timeout()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            if (n == 1) { await ReadHello(s, ct); await HoldOpen(s, ct); }
            else { await AckHello(s, ct); await HoldOpen(s, ct); }
        });
        Start(link);
        await Until(() => !_hellos.IsEmpty);
        _time.Advance(TimeSpan.FromSeconds(9));
        await Settle();
        Assert.Equal(0, link.DisconnectCount);
        _time.Advance(TimeSpan.FromSeconds(1));
        await WaitBackingOff(link, 1);
        Assert.Contains("warn|link.disconnected|TimeoutException", _log.Lines);
        await ServerListening(2);
        _time.Advance(TimeSpan.FromSeconds(1));
        await Until(() => link.ConnectedCount == 1);
    }

    [Fact]
    public async Task Rejection_with_a_malformed_code_logs_unknown()
    {
        var link = NewLink();
        Serve(async (s, n, ct) =>
        {
            await ReadHello(s, ct);
            await FrameCodec.WriteAsync(s, new JsonObject
            {
                ["requestId"] = 1,
                ["ok"] = false,
                ["error"] = new JsonObject { ["code"] = "free text\nfrom the peer", ["message"] = "bad" },
            }, ct);
            await HoldOpen(s, ct);
        });
        Start(link);
        await WaitBackingOff(link, 1);
        Assert.Contains("warn|link.hello_rejected|unknown", _log.Lines);
        Assert.DoesNotContain("free text", _log.All, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Server_close_while_idle_is_noticed_without_waiting_for_a_ping()
    {
        var link = NewLink();
        Serve(async (s, n, ct) => { await AckHello(s, ct); });
        Start(link);
        await WaitBackingOff(link, 1);
        Assert.Equal(1, link.ConnectedCount);
    }

    private async Task AssertStopsQuickly(AdapterLink link)
    {
        _cts.Cancel();
        await _run!.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(_run.IsCompletedSuccessfully);
        Assert.Equal(AdapterLinkState.Stopped, link.State);
    }

    [Fact]
    public async Task Cancel_during_connect()
    {
        var link = NewLink(new BlockingConnector());
        Start(link);
        await Until(() => link.ConnectAttempts == 1);
        await AssertStopsQuickly(link);
    }

    [Fact]
    public async Task Cancel_while_waiting_for_ack()
    {
        var link = NewLink();
        Serve(async (s, n, ct) => { await ReadHello(s, ct); await HoldOpen(s, ct); });
        Start(link);
        await Until(() => !_hellos.IsEmpty);
        await AssertStopsQuickly(link);
    }

    [Fact]
    public async Task Cancel_while_idle_between_pings()
    {
        var link = NewLink();
        Serve(async (s, n, ct) => { await AckHello(s, ct); await HoldOpen(s, ct); });
        Start(link);
        await Until(() => link.State == AdapterLinkState.Connected);
        await AssertStopsQuickly(link);
    }

    [Fact]
    public async Task Cancel_during_backoff()
    {
        var link = NewLink(new MapConnector(_pipe, failFirst: _ => true));
        Start(link);
        await WaitBackingOff(link, 1);
        await AssertStopsQuickly(link);
    }
}
