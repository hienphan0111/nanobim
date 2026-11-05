using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Identity;

namespace NanoBIM.RevitAddin.Core;

public sealed class AdapterHelloRejectedException : Exception
{
    public AdapterHelloRejectedException(string code) : base("hello rejected: " + code)
    {
        Code = code;
    }

    public string Code { get; }
}

public sealed class AdapterProtocolException : Exception
{
    public AdapterProtocolException(string message) : base(message)
    {
    }
}

/// <summary>Connects to the agent's add-in pipe, says hello, pings, and reconnects with backoff. No Revit types.</summary>
public sealed class AdapterLink : IAdapterRequestChannel, IAdapterLinkSignals
{
    private sealed record PendingRequest(string Method, JsonObject Payload, TaskCompletionSource<JsonObject> Reply);

    private Channel<PendingRequest>? _pending;

    private const int NonceBytes = 32;
    private const int MaxBackoffShift = 30;
    private static readonly Regex HashPattern = new(@"^[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    // The rejection code comes from the peer; only a well-formed error code may reach the log (SEC-10).
    private static readonly Regex ErrorCodePattern = new(@"^[A-Z][A-Z0-9_]{0,63}\z", RegexOptions.CultureInvariant);

    private readonly AdapterIdentity _identity;
    private readonly Func<string> _currentUserSid;
    private readonly IPipeConnector _connector;
    private readonly TimeProvider _time;
    private readonly IAdapterLog _log;
    private readonly AdapterLinkOptions _options;

    private int _state = (int)AdapterLinkState.Connecting;
    private long _connectAttempts;
    private long _connectedCount;
    private long _disconnectCount;
    private long _pingRoundTrips;

    public AdapterLink(
        AdapterIdentity identity,
        Func<string> currentUserSid,
        IPipeConnector connector,
        TimeProvider time,
        IAdapterLog log,
        AdapterLinkOptions? options = null)
    {
        _identity = identity ?? throw new ArgumentNullException(nameof(identity));
        _currentUserSid = currentUserSid ?? throw new ArgumentNullException(nameof(currentUserSid));
        _connector = connector ?? throw new ArgumentNullException(nameof(connector));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _options = options ?? new AdapterLinkOptions();
    }

    public AdapterLinkState State => (AdapterLinkState)Volatile.Read(ref _state);

    /// <summary>Raised after every state change (on the link's thread).</summary>
    public event Action<AdapterLinkState>? StateChanged;

    /// <summary>Raised on the link's thread right after every successful hello. Handlers must not block.</summary>
    public event Action? HelloOk;

    /// <summary>Raised on the reader thread for every notification frame (the type, or empty if absent). Never a reply. Handlers must not block.</summary>
    public event Action<string>? NotificationReceived;

    /// <summary>Raised on the link's thread after each answered ping. Handlers must not block.</summary>
    public event Action? PingTick;

    /// <summary>Raised on the link's thread when a session that had said hello ends. Handlers must not block.</summary>
    public event Action? SessionEnded;

    /// <summary>
    /// Queues a request on the current session; the session loop sends it between pings over the same stream.
    /// Faults when there is no session, the session ends first, the reply is an error, or the reply times out
    /// (the last two also drop the session so the link reconnects).
    /// </summary>
    public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
    {
        if (method is null) throw new ArgumentNullException(nameof(method));
        if (payload is null) throw new ArgumentNullException(nameof(payload));
        ct.ThrowIfCancellationRequested();
        var pending = Volatile.Read(ref _pending);
        var tcs = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (pending is null || !pending.Writer.TryWrite(new PendingRequest(method, payload, tcs)))
        {
            throw new InvalidOperationException("no active adapter session");
        }
        return tcs.Task;
    }

    public long ConnectAttempts => Interlocked.Read(ref _connectAttempts);

    /// <summary>Number of successful hellos.</summary>
    public long ConnectedCount => Interlocked.Read(ref _connectedCount);

    public long DisconnectCount => Interlocked.Read(ref _disconnectCount);

    /// <summary>Ping replies received; incremented once the next ping wait is armed.</summary>
    public long PingRoundTrips => Interlocked.Read(ref _pingRoundTrips);

    public async Task RunAsync(CancellationToken ct)
    {
        var failures = 0;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                SetState(AdapterLinkState.Connecting);
                try
                {
                    var pipeName = PipeNames.AddinPipeShortName(_currentUserSid());
                    Interlocked.Increment(ref _connectAttempts);
                    var stream = await _connector.ConnectAsync(pipeName, ct).ConfigureAwait(false);
                    try
                    {
                        await RunSessionAsync(stream, ct, () => failures = 0).ConfigureAwait(false);
                        throw new EndOfStreamException();
                    }
                    finally
                    {
#if NET
                        await stream.DisposeAsync().ConfigureAwait(false);
#else
                        stream.Dispose();
#endif
                    }
                }
                catch (Exception) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    Interlocked.Increment(ref _disconnectCount);
                    SafeLog("warn", "link.disconnected", ex.GetType().Name);
                }

                failures++;
                var delay = NextDelay(failures);
                var wait = Delay(delay, ct);
                SetState(AdapterLinkState.BackingOff);
                await wait.ConfigureAwait(false);
            }
        }
        catch (Exception)
        {
            // Cancellation of the backoff delay (or anything unexpected after cancel): the link just stops.
        }
        finally
        {
            SetState(AdapterLinkState.Stopped);
        }
    }

    private static double Clamp(double value, double min, double max) =>
#if NET
        Math.Clamp(value, min, max);
#else
        Net48Compat.Clamp(value, min, max);
#endif

    private Task Delay(TimeSpan delay, CancellationToken ct) =>
#if NET
        Task.Delay(delay, _time, ct);
#else
        _time.Delay(delay, ct);
#endif

    private CancellationTokenSource TimeoutSource(TimeSpan timeout) =>
#if NET
        new(timeout, _time);
#else
        _time.CreateCancellationTokenSource(timeout);
#endif

    private TimeSpan NextDelay(int failures)
    {
        var shift = Math.Min(failures - 1, MaxBackoffShift);
        var ticks = Math.Min(_options.InitialBackoff.TotalSeconds * Math.Pow(2, shift), _options.MaxBackoff.TotalSeconds);
        double jitter;
        try
        {
            jitter = _options.Jitter();
        }
        catch (Exception)
        {
            jitter = 1.0;
        }
        return TimeSpan.FromSeconds(ticks * Clamp(jitter, 0.8, 1.2));
    }

    private async Task RunSessionAsync(Stream stream, CancellationToken ct, Action onHelloOk)
    {
        using var readerCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
#if !NET
        // .NET Framework pipe streams check the token only when a read starts; closing the stream is what
        // aborts a pending read, so stop and session teardown cannot hang on a silent peer.
        using var abortRead = readerCts.Token.Register(static s => ((Stream)s!).Dispose(), stream);
#endif
        var frames = Channel.CreateUnbounded<JsonObject>();
        var pending = Channel.CreateUnbounded<PendingRequest>();
        var readerTask = ReadLoopAsync(stream, frames.Writer, readerCts.Token);
        try
        {
#if NET
            var nonce = Convert.ToHexString(RandomNumberGenerator.GetBytes(NonceBytes)).ToLowerInvariant();
#else
            var nonce = Net48Compat.ToLowerHex(Net48Compat.RandomBytes(NonceBytes));
#endif
            var reply = await RequestAsync(stream, BuildRequest(1, "channel.hello", BuildHelloPayload(nonce)), frames.Reader, readerTask, ct).ConfigureAwait(false);
            ValidateHelloReply(reply, nonce);
            onHelloOk();
            Interlocked.Increment(ref _connectedCount);
            SafeLog("info", "link.connected", null);

            long nextId = 2;
            var idle = Delay(_options.PingInterval, ct);
            var pendingWait = pending.Reader.WaitToReadAsync(CancellationToken.None).AsTask();
            Volatile.Write(ref _pending, pending);
            SetState(AdapterLinkState.Connected);
            try
            {
                HelloOk?.Invoke();
            }
            catch (Exception)
            {
                // observers must not break the link
            }
            while (true)
            {
                var first = await Task.WhenAny(idle, readerTask, pendingWait).ConfigureAwait(false);
                if (first == readerTask)
                {
                    await readerTask.ConfigureAwait(false);
                    throw new EndOfStreamException();
                }
                if (first == pendingWait)
                {
                    await pendingWait.ConfigureAwait(false);
                    while (pending.Reader.TryRead(out var item))
                    {
                        var rid = nextId++;
                        try
                        {
                            var answer = await RequestAsync(stream, BuildRequest(rid, item.Method, item.Payload), frames.Reader, readerTask, ct).ConfigureAwait(false);
                            if (!IsOkReply(answer, rid))
                            {
                                throw new AdapterProtocolException("request reply invalid");
                            }
                            item.Reply.TrySetResult(answer);
                        }
                        catch (Exception ex)
                        {
                            item.Reply.TrySetException(ex);
                            throw;
                        }
                    }
                    pendingWait = pending.Reader.WaitToReadAsync(CancellationToken.None).AsTask();
                    continue;
                }
                await idle.ConfigureAwait(false);

                var id = nextId++;
                var pong = await RequestAsync(stream, BuildRequest(id, "agent.ping", new JsonObject()), frames.Reader, readerTask, ct).ConfigureAwait(false);
                if (!IsOkReply(pong, id))
                {
                    throw new AdapterProtocolException("ping reply invalid");
                }
                // Arm the next wait before counting, so an observer of PingRoundTrips can advance time safely.
                idle = Delay(_options.PingInterval, ct);
                Interlocked.Increment(ref _pingRoundTrips);
                RaiseSignal(PingTick);
            }
        }
        finally
        {
            var announced = Volatile.Read(ref _pending) is not null;
            Volatile.Write(ref _pending, null);
            if (announced)
            {
                RaiseSignal(SessionEnded);
            }
            pending.Writer.TryComplete();
            while (pending.Reader.TryRead(out var orphan))
            {
                orphan.Reply.TrySetException(new IOException("adapter session ended"));
            }
            readerCts.Cancel();
            try
            {
                await readerTask.ConfigureAwait(false);
            }
            catch (Exception)
            {
                // already surfaced (or irrelevant) through the session path
            }
        }
    }

    private async Task ReadLoopAsync(Stream stream, ChannelWriter<JsonObject> writer, CancellationToken ct)
    {
        try
        {
            while (true)
            {
                var frame = await FrameCodec.ReadAsync(stream, ct).ConfigureAwait(false);
                if (frame is null)
                {
                    return;
                }
                if (frame["kind"] is JsonValue kind && kind.TryGetValue<string>(out var k) && k == "notification")
                {
                    RaiseNotification(frame["type"] is JsonValue t && t.TryGetValue<string>(out var type) ? type : string.Empty);
                    continue;
                }
                await writer.WriteAsync(frame, ct).ConfigureAwait(false);
            }
        }
        finally
        {
            writer.TryComplete();
        }
    }

    private void RaiseNotification(string type)
    {
        try
        {
            NotificationReceived?.Invoke(type);
        }
        catch (Exception)
        {
            // observers must not break the link
        }
    }

    private void RaiseSignal(Action? signal)
    {
        try
        {
            signal?.Invoke();
        }
        catch (Exception)
        {
            // observers must not break the link
        }
    }

    /// <summary>Sends one request and returns the next non-notification frame. The ReplyTimeout deadline is armed before the write, so it covers a stalled write too.</summary>
    private async Task<JsonObject> RequestAsync(Stream stream, JsonObject request, ChannelReader<JsonObject> reader, Task readerTask, CancellationToken ct)
    {
        using var timeout = TimeoutSource(_options.ReplyTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
        try
        {
            await FrameCodec.WriteAsync(stream, request, linked.Token).ConfigureAwait(false);
            return await reader.ReadAsync(linked.Token).ConfigureAwait(false);
        }
        catch (ChannelClosedException)
        {
            await readerTask.ConfigureAwait(false);
            throw new EndOfStreamException();
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeout.IsCancellationRequested)
        {
            throw new TimeoutException();
        }
    }

    private JsonObject BuildHelloPayload(string nonce) => new()
    {
        ["channelVersion"] = 1,
        ["adapterBuildHash"] = _identity.AdapterBuildHash,
        ["adapterContractVersion"] = _identity.AdapterContractVersion,
        ["revitMajor"] = _identity.RevitMajor,
        ["revitBuild"] = _identity.RevitBuild,
        ["processId"] = _identity.ProcessId,
        ["sessionId"] = _identity.SessionId.ToString("D"),
        ["nonce"] = nonce,
    };

    private static JsonObject BuildRequest(long id, string method, JsonObject payload) => new()
    {
        ["requestId"] = id,
        ["method"] = method,
        ["payload"] = payload,
    };

    private static bool IsOkReply(JsonObject reply, long id) =>
        reply["requestId"] is JsonValue rid && rid.TryGetValue<long>(out var r) && r == id
        && reply["ok"] is JsonValue ok && ok.TryGetValue<bool>(out var b) && b;

    private void ValidateHelloReply(JsonObject reply, string nonce)
    {
        if (reply["requestId"] is not JsonValue rid || !rid.TryGetValue<long>(out var r) || r != 1)
        {
            throw new AdapterProtocolException("hello reply requestId mismatch");
        }
        if (reply["ok"] is not JsonValue okNode || !okNode.TryGetValue<bool>(out var ok))
        {
            throw new AdapterProtocolException("hello reply has no ok");
        }
        if (!ok)
        {
            var code = (reply["error"] as JsonObject)?["code"] is JsonValue c && c.TryGetValue<string>(out var s) && ErrorCodePattern.IsMatch(s) ? s : "unknown";
            SafeLog("warn", "link.hello_rejected", code);
            throw new AdapterHelloRejectedException(code);
        }
        if (reply["result"] is not JsonObject result
            || !(result["bridgeVersion"] is JsonValue bv && bv.TryGetValue<long>(out var v) && v == 1)
            || !(result["nonce"] is JsonValue n && n.TryGetValue<string>(out var echoed) && string.Equals(echoed, nonce, StringComparison.Ordinal))
            || !(result["agentBuildHash"] is JsonValue h && h.TryGetValue<string>(out var hash) && HashPattern.IsMatch(hash))
            || result["capabilities"] is not JsonArray caps
            || !caps.All(x => x is JsonValue cv && cv.TryGetValue<string>(out _))
            || !(result["acceptedAt"] is JsonValue a && a.TryGetValue<string>(out _)))
        {
            throw new AdapterProtocolException("hello ack invalid");
        }
    }

    private void SetState(AdapterLinkState state)
    {
        Volatile.Write(ref _state, (int)state);
        try
        {
            StateChanged?.Invoke(state);
        }
        catch (Exception)
        {
            // observers must not break the link
        }
    }

    private void SafeLog(string level, string name, string? detail)
    {
        try
        {
            _log.Write(level, name, detail);
        }
        catch (Exception)
        {
            // logging must not break the link
        }
    }
}
