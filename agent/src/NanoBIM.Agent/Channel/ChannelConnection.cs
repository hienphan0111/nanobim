using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Logging;

namespace NanoBIM.Agent.Channel;

public sealed class ChannelConnectionOptions
{
    public TimeSpan WriteTimeout { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan HelloTimeout { get; init; } = TimeSpan.FromSeconds(30);
    /// <summary>Test hook: called with the number of frames waiting to be written.</summary>
    internal Action<int>? QueueDepthObserver { get; init; }
}

/// <summary>
/// Stream-level agent-channel dispatcher: reads request frames, enforces hello-first, routes to
/// <see cref="MethodRegistry"/>, bounds in-flight work and deadlines, writes replies through one writer.
/// </summary>
public sealed partial class ChannelConnection
{
    public const int MaxInFlight = 32;
    /// <summary>32 slots plus one rejection frame (queued or being written).</summary>
    public const int MaxQueuedFrames = MaxInFlight + 1;
    public const long MaxRequestId = 9_007_199_254_740_991;
    private const int MaxMethodLength = 200;
    private const string HelloMethod = "channel.hello";

    private static readonly Dictionary<string, string> Messages = new()
    {
        ["CHANNEL_HELLO_REQUIRED"] = "Handshake required",
        ["INVALID_REQUEST"] = "Invalid request",
        ["METHOD_NOT_FOUND"] = "Unknown method",
        ["BACKPRESSURE"] = "Too many requests in flight",
        ["DEADLINE_EXCEEDED"] = "Deadline exceeded",
        ["DUPLICATE_REQUEST_ID"] = "Request id already in flight",
        ["INTERNAL"] = "Internal error",
    };

    private readonly IHelloHandler _hello;
    private readonly MethodRegistry _registry;
    private readonly IChannelLog _log;
    private readonly ChannelConnectionOptions _options;

    public ChannelConnection(
        IHelloHandler hello,
        MethodRegistry registry,
        IChannelLog log,
        ChannelConnectionOptions? options = null)
    {
        _hello = hello ?? throw new ArgumentNullException(nameof(hello));
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _options = options ?? new ChannelConnectionOptions();
    }

    [GeneratedRegex(@"^[a-z]+\.[A-Za-z]+\z")]
    private static partial Regex MethodPattern();

    public Task<CloseReason> RunAsync(Stream stream, ConnectionContext ctx, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(ctx);
        return new Session(this, stream, ctx, ct).RunAsync();
    }

    private sealed record Request(long Id, string Method, JsonNode? Payload);

    private sealed class Entry(long id)
    {
        public long Id { get; } = id;
        public int Pending = 2; // reply taken by the writer + handler finished
        public int ReplyReleased;
    }

    private readonly record struct HandlerOutcome(bool Ok, JsonNode? Result);

    private sealed class WriteItem(byte[] bytes, Entry? entry)
    {
        public byte[] Bytes { get; } = bytes;
        public Entry? Entry { get; } = entry;
        public TaskCompletionSource Done { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class Session
    {
        private readonly ChannelConnection _owner;
        private readonly Stream _stream;
        private readonly ConnectionContext _ctx;
        private readonly CancellationTokenSource _conn;
        private readonly ConcurrentDictionary<long, Entry> _inFlight = new();
        private readonly ConcurrentDictionary<long, Task> _tracked = new();
        private readonly System.Threading.Channels.Channel<WriteItem> _queue =
            System.Threading.Channels.Channel.CreateUnbounded<WriteItem>(new() { SingleReader = true });
        private readonly object _gate = new(); // dispatch (reader) and reply release (writer) serialize here
        private readonly SemaphoreSlim _writeSlots = new(MaxQueuedFrames, MaxQueuedFrames);
        private int _busy;
        private int _queued;
        private readonly object _reasonGate = new();
        private CloseReason? _reason;
        private long _seq;

        public Session(ChannelConnection owner, Stream stream, ConnectionContext ctx, CancellationToken outer)
        {
            _owner = owner;
            _stream = stream;
            _ctx = ctx;
            _conn = CancellationTokenSource.CreateLinkedTokenSource(outer);
        }

        private string Id => _ctx.ConnectionId;

        public async Task<CloseReason> RunAsync()
        {
            _owner._log.ConnectionAccepted(Id);
            var writer = Task.Run(WriterLoopAsync);
            try
            {
                await ReadLoopAsync().ConfigureAwait(false);
            }
            catch (FrameException ex)
            {
                SetReason(CloseReason.FrameError(ex.Code));
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException)
            {
                SetReason(CloseReason.IoError);
            }
            catch (OperationCanceledException)
            {
                SetReason(CloseReason.Cancelled);
            }

            var reason = SetReason(CloseReason.Cancelled);
            await _conn.CancelAsync().ConfigureAwait(false);
            // Handlers must observe cancellation; there is no abandonment, so wait for every one.
            while (!_tracked.IsEmpty)
            {
                await Task.WhenAll(_tracked.Values).ConfigureAwait(false);
            }
            _queue.Writer.TryComplete();
            await writer.ConfigureAwait(false);
            _owner._log.ConnectionClosed(Id, reason.ToString());
            _conn.Dispose();
            return reason;
        }

        private CloseReason SetReason(CloseReason reason)
        {
            lock (_reasonGate)
            {
                _reason ??= reason;
                return _reason.Value;
            }
        }

        private void Close(CloseReason reason)
        {
            SetReason(reason);
            _conn.Cancel();
        }

        private async Task ReadLoopAsync()
        {
            if (!await HelloAsync().ConfigureAwait(false)) return;

            while (true)
            {
                var frame = await FrameCodec.ReadAsync(_stream, _conn.Token).ConfigureAwait(false);
                if (frame is null)
                {
                    SetReason(CloseReason.ClientEof);
                    return;
                }

                var request = Parse(frame, out var readableId);
                if (request is null)
                {
                    if (readableId is null)
                    {
                        _owner._log.RequestError(Id, null, "INVALID_REQUEST");
                        SetReason(CloseReason.ProtocolViolation("INVALID_REQUEST"));
                        return;
                    }
                    await SendErrorAsync(readableId.Value, null, "INVALID_REQUEST").ConfigureAwait(false);
                    continue;
                }

                if (request.Method == HelloMethod)
                {
                    await SendErrorAsync(request.Id, request.Method, "CHANNEL_HELLO_REQUIRED").ConfigureAwait(false);
                    SetReason(CloseReason.ProtocolViolation("CHANNEL_HELLO_REQUIRED"));
                    return;
                }

                await DispatchAsync(request).ConfigureAwait(false);
            }
        }

        /// <returns>true when the handshake succeeded and dispatch may begin.</returns>
        private async Task<bool> HelloAsync()
        {
            var frame = await FrameCodec.ReadAsync(_stream, _conn.Token).ConfigureAwait(false);
            if (frame is null)
            {
                SetReason(CloseReason.ClientEof);
                return false;
            }

            var request = Parse(frame, out var readableId);
            if (request is null)
            {
                if (readableId is not null)
                {
                    await SendErrorAsync(readableId.Value, null, "INVALID_REQUEST").ConfigureAwait(false);
                }
                SetReason(CloseReason.ProtocolViolation("INVALID_REQUEST"));
                return false;
            }

            if (request.Method != HelloMethod)
            {
                await SendErrorAsync(request.Id, request.Method, "CHANNEL_HELLO_REQUIRED").ConfigureAwait(false);
                SetReason(CloseReason.ProtocolViolation("CHANNEL_HELLO_REQUIRED"));
                return false;
            }

            HelloOutcome outcome;
            using (var helloCts = CancellationTokenSource.CreateLinkedTokenSource(_conn.Token))
            {
                helloCts.CancelAfter(_owner._options.HelloTimeout);
                try
                {
                    outcome = await _owner._hello.HandleAsync(request.Payload ?? new JsonObject(), _ctx, helloCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!_conn.IsCancellationRequested)
                {
                    outcome = HelloOutcome.Reject("DEADLINE_EXCEEDED");
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    outcome = HelloOutcome.Reject("INTERNAL");
                }
            }

            if (outcome.Ack is { } ack)
            {
                _owner._log.HelloOk(Id);
                await SendResultAsync(request.Id, ack).ConfigureAwait(false);
                return true;
            }

            var code = outcome.ErrorCode!;
            _owner._log.HelloRejected(Id, code);
            await SendErrorAsync(request.Id, null, code, log: false).ConfigureAwait(false);
            SetReason(CloseReason.HelloRejected(code));
            return false;
        }

        private async Task DispatchAsync(Request request)
        {
            string? rejection = null;
            MethodRegistry.Registration? registration = null;
            Entry? entry = null;
            // Same lock as the writer's reply release: a client that saw a reply can reuse its id at once.
            lock (_gate)
            {
                if (_inFlight.ContainsKey(request.Id)) rejection = "DUPLICATE_REQUEST_ID";
                else if (!_owner._registry.TryGet(request.Method, out registration)) rejection = "METHOD_NOT_FOUND";
                // Slots are held until the reply is taken by the writer and any cancelled handler has finished.
                else if (Volatile.Read(ref _busy) >= MaxInFlight) rejection = "BACKPRESSURE";
                else
                {
                    entry = new Entry(request.Id);
                    _inFlight[request.Id] = entry;
                    Interlocked.Increment(ref _busy);
                }
            }
            if (entry is null || registration is null)
            {
                await SendErrorAsync(request.Id, request.Method, rejection!).ConfigureAwait(false);
                return;
            }
            var reqCts = CancellationTokenSource.CreateLinkedTokenSource(_conn.Token);
            var handler = RunHandlerAsync(entry, registration, request.Payload, reqCts.Token);
            Track(MonitorAsync(entry, request, registration, handler, reqCts));
        }

        private void Track(Task task)
        {
            var key = Interlocked.Increment(ref _seq);
            _tracked[key] = task;
            _ = task.ContinueWith(
                _ => { _tracked.TryRemove(new KeyValuePair<long, Task>(key, task)); }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }

        // The handler task is tracked itself and never faults: its outcome is returned as a value.
        private Task<HandlerOutcome> RunHandlerAsync(Entry entry, MethodRegistry.Registration registration, JsonNode? payload, CancellationToken token)
        {
            var task = Task.Run(async () =>
            {
                try
                {
                    return new HandlerOutcome(true, await registration.Handler(payload, token).ConfigureAwait(false));
                }
                catch (Exception)
                {
                    return new HandlerOutcome(false, null);
                }
                finally
                {
                    Settle(entry);
                }
            });
            Track(task);
            return task;
        }

        // A slot frees only when both the reply is written and the handler has finished.
        private void Settle(Entry entry)
        {
            if (Interlocked.Decrement(ref entry.Pending) == 0) Interlocked.Decrement(ref _busy);
        }

        private async Task MonitorAsync(
            Entry entry, Request request, MethodRegistry.Registration registration, Task<HandlerOutcome> handler, CancellationTokenSource reqCts)
        {
            try
            {
                using var timerCts = CancellationTokenSource.CreateLinkedTokenSource(_conn.Token);
                var timer = Task.Delay(registration.Deadline, timerCts.Token);
                var winner = await Task.WhenAny(handler, timer).ConfigureAwait(false);
                if (_conn.IsCancellationRequested) return;

                if (winner == handler)
                {
                    timerCts.Cancel();
                    var outcome = await handler.ConfigureAwait(false);
                    if (outcome.Ok) await SendResultAsync(request.Id, outcome.Result, request.Method, entry).ConfigureAwait(false);
                    else await SendErrorAsync(request.Id, request.Method, "INTERNAL", entry: entry).ConfigureAwait(false);
                }
                else
                {
                    await reqCts.CancelAsync().ConfigureAwait(false);
                    await SendErrorAsync(request.Id, request.Method, "DEADLINE_EXCEEDED", entry: entry).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException)
            {
                // connection closing
            }
            finally
            {
                // No-op when the writer already took the reply; frees the id if the connection closed first.
                ReleaseReply(entry);
                // The handler may still be draining; its token source is disposed once it ends.
                _ = handler.ContinueWith(
                    _ => reqCts.Dispose(), CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            }
        }

        // Called when the writer dequeues the reply (before the bytes are written), under the dispatch lock.
        private void ReleaseReply(Entry entry)
        {
            if (Interlocked.Exchange(ref entry.ReplyReleased, 1) != 0) return;
            lock (_gate)
            {
                // Ownership-aware: only removes this entry, never a newer request that reused the id.
                _inFlight.TryRemove(new KeyValuePair<long, Entry>(entry.Id, entry));
            }
            Settle(entry);
        }

        private Request? Parse(JsonObject frame, out long? readableId)
        {
            readableId = ReadRequestId(frame);
            if (readableId is null || frame.Count != 3) return null;
            if (!frame.TryGetPropertyValue("method", out var m) || m is not JsonValue mv
                || !mv.TryGetValue<string>(out var method)
                || method.Length > MaxMethodLength || !MethodPattern().IsMatch(method))
            {
                return null;
            }
            if (!frame.TryGetPropertyValue("payload", out var payload)) return null;
            // A JSON null payload is schema-valid and reaches the handler as null.
            return new Request(readableId.Value, method, payload);
        }

        private static long? ReadRequestId(JsonObject frame)
        {
            if (!frame.TryGetPropertyValue("requestId", out var node) || node is not JsonValue value) return null;
            if (!value.TryGetValue<JsonElement>(out var el))
            {
                // Nodes built in-process (not parsed) carry CLR numbers.
                return value.TryGetValue<long>(out var l) && l is >= 1 and <= MaxRequestId ? l : null;
            }
            if (el.ValueKind != JsonValueKind.Number) return null;
            if (el.TryGetInt64(out var id)) return id is >= 1 and <= MaxRequestId ? id : null;

            // Integral by value (7.0, 7e0, 70e-1), parsed exactly. Text beyond decimal's 28 digits could be
            // silently rounded by the parser, so it is treated as not readable instead.
            var raw = el.GetRawText();
            if (raw.Length > 28
                || !decimal.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var d)
                || d != decimal.Truncate(d)
                || d < 1 || d > MaxRequestId)
            {
                return null;
            }
            return (long)d;
        }

        private async Task SendResultAsync(long requestId, JsonNode? result, string? method = null, Entry? entry = null)
        {
            byte[]? bytes = null;
            try
            {
                var reply = new JsonObject
                {
                    ["requestId"] = requestId,
                    ["ok"] = true,
                    ["result"] = result?.Parent is null ? result : result.DeepClone(),
                };
                bytes = FrameCodec.Encode(reply);
            }
            catch (Exception)
            {
                // Depth, oversize or any other encoding failure: fall back to a fixed INTERNAL reply.
            }
            if (bytes is null)
            {
                await SendErrorAsync(requestId, method, "INTERNAL", entry: entry).ConfigureAwait(false);
                return;
            }
            await WriteAsync(bytes, entry).ConfigureAwait(false);
        }

        private async Task SendErrorAsync(long requestId, string? method, string code, bool log = true, Entry? entry = null)
        {
            if (log) _owner._log.RequestError(Id, method, code);
            var retryable = code is "BACKPRESSURE" or "DEADLINE_EXCEEDED";
            byte[] bytes;
            try
            {
                bytes = FrameCodec.Encode(new JsonObject
                {
                    ["requestId"] = requestId,
                    ["ok"] = false,
                    ["error"] = new JsonObject
                    {
                        ["code"] = code,
                        ["message"] = Messages.GetValueOrDefault(code, "Request failed"),
                        ["correlationId"] = Guid.NewGuid().ToString(),
                        ["retryable"] = retryable,
                    },
                });
            }
            catch (Exception)
            {
                // Even the fixed error cannot be encoded: never release a request silently, close instead.
                if (entry is not null) ReleaseReply(entry);
                Close(CloseReason.IoError);
                return;
            }
            await WriteAsync(bytes, entry).ConfigureAwait(false);
        }

        private async Task WriteAsync(byte[] bytes, Entry? entry = null)
        {
            // At most MaxQueuedFrames frames wait or are being written; beyond that the caller (and so the
            // reader, for rejections) stops until the writer drains.
            try
            {
                await _writeSlots.WaitAsync(_conn.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                if (entry is not null) ReleaseReply(entry);
                return;
            }
            var item = new WriteItem(bytes, entry);
            var depth = Interlocked.Increment(ref _queued);
            _owner._options.QueueDepthObserver?.Invoke(depth);
            if (!_queue.Writer.TryWrite(item))
            {
                Interlocked.Decrement(ref _queued);
                _writeSlots.Release();
                if (entry is not null) ReleaseReply(entry);
                return;
            }
            await item.Done.Task.ConfigureAwait(false);
        }

        private async Task WriterLoopAsync()
        {
            var reader = _queue.Reader;
            while (await reader.WaitToReadAsync().ConfigureAwait(false))
            {
                while (reader.TryRead(out var item))
                {
                    // Release the id and slot as the writer takes the frame, before the bytes go out.
                    if (item.Entry is { } entry) ReleaseReply(entry);
                    if (!_conn.IsCancellationRequested) await WriteOneAsync(item.Bytes).ConfigureAwait(false);
                    Interlocked.Decrement(ref _queued);
                    _writeSlots.Release();
                    item.Done.TrySetResult();
                }
            }
        }

        private async Task WriteOneAsync(byte[] bytes)
        {
            try
            {
                await WriteFrameAsync(bytes).WaitAsync(_owner._options.WriteTimeout, _conn.Token).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                Close(CloseReason.IoError);
            }
            catch (OperationCanceledException)
            {
                // connection closing
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException)
            {
                Close(CloseReason.IoError);
            }
        }

        private async Task WriteFrameAsync(byte[] bytes)
        {
            await _stream.WriteAsync(bytes, _conn.Token).ConfigureAwait(false);
            await _stream.FlushAsync(_conn.Token).ConfigureAwait(false);
        }
    }
}
