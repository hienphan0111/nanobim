using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Threading.Channels;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Logging;

namespace NanoBIM.Agent.Pipes;

/// <summary>No server handle for the pipe name is left (the name is taken by someone else, or the first instance could not be created).</summary>
public sealed class PipeNameInUseException(Exception? inner = null)
    : Exception("pipe name is already in use", inner);

/// <summary>
/// Accept loop over a pool of at most <see cref="MaxConnections"/> (default; configurable 1..<see cref="MaxConnectionsLimit"/>) + 1 instances (up to the cap served, 1 listening or held).
/// Semantics (same on Linux and Windows):
/// <list type="bullet">
/// <item>Ownership: the first instance is created at startup (<c>FirstPipeInstance</c> on Windows; failure ends the run
/// with <see cref="PipeNameInUseException"/>, exit code 3). Instances are recycled: a finished connection's instance is
/// <c>Disconnect()</c>ed and reused (idle pool). Instances are disposed only at shutdown, plus broken ones (Disconnect
/// threw) once another instance is open; the last open handle is never disposed while the server runs.</item>
/// <item>The cap (constructor <c>maxConnections</c>, default <see cref="MaxConnections"/>) counts connections that are <b>served</b>, not OS-level connects.
/// A further client's connect may complete (Linux socket backlog, Windows listener instance), but its frames are not
/// read until a served connection closes; exactly one such connection is held, and no new listener is created while
/// it is held, so later clients wait in the OS backlog or block. The client's own hello deadline still applies.</item>
/// <item>Growing the pool fails: log <c>pipe.instance_failed</c>, keep serving with the existing instances, retry with
/// 1 s, 2 s, 4 s ... capped at 30 s. A failure never disposes an instance and never ends the run.</item>
/// </list>
/// </summary>
public sealed class PipeServer
{
    public const int MaxConnections = 4;
    /// <summary>Sanity guard on the constructor's <c>maxConnections</c> (issue #402 decision).</summary>
    public const int MaxConnectionsLimit = 64;
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromSeconds(30);

    private readonly IPipeFactory _factory;
    private readonly IPeerProcessIdProvider _peers;
    private readonly ChannelConnection _connection;
    private readonly IChannelLog _log;
    private readonly TimeSpan _initialBackoff;
    private readonly Action<NamedPipeServerStream> _disconnect;
    private readonly Action<NamedPipeServerStream> _dispose;
    private readonly Func<bool>? _onFirstInstance;
    private readonly int _maxConnections;
    private readonly Action<ConnectionContext>? _onConnectionClosed;

    /// <param name="disconnect">Seam for tests (<c>NamedPipeServerStream</c> is sealed); defaults to <c>stream.Disconnect()</c>.</param>
    /// <param name="dispose">Seam for tests to record real disposals; defaults to <c>stream.Dispose()</c>.</param>
    /// <param name="onFirstInstance">Called once, after the first instance exists; returning false stops the server (run ends normally).</param>
    /// <param name="maxConnections">Served-connection cap, 1..<see cref="MaxConnectionsLimit"/>; defaults to <see cref="MaxConnections"/>.</param>
    /// <param name="onConnectionClosed">Invoked once per served connection after it ends (even on throw/cancel), before the instance is recycled. Runs on the connection's task, so calls for different connections may overlap. Exceptions are logged (<c>pipe.instance_failed</c>) and swallowed.</param>
    public PipeServer(IPipeFactory factory, IPeerProcessIdProvider peers, ChannelConnection connection, IChannelLog log,
        TimeSpan? initialBackoff = null, Action<NamedPipeServerStream>? disconnect = null, Action<NamedPipeServerStream>? dispose = null,
        Func<bool>? onFirstInstance = null, int maxConnections = MaxConnections, Action<ConnectionContext>? onConnectionClosed = null)
    {
        _factory = factory ?? throw new ArgumentNullException(nameof(factory));
        _peers = peers ?? throw new ArgumentNullException(nameof(peers));
        _connection = connection ?? throw new ArgumentNullException(nameof(connection));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _initialBackoff = initialBackoff ?? TimeSpan.FromSeconds(1);
        _disconnect = disconnect ?? (s => s.Disconnect());
        _dispose = dispose ?? (s => s.Dispose());
        _onFirstInstance = onFirstInstance;
        if (maxConnections is < 1 or > MaxConnectionsLimit)
            throw new ArgumentOutOfRangeException(nameof(maxConnections), maxConnections, $"must be in 1..{MaxConnectionsLimit}");
        _maxConnections = maxConnections;
        _onConnectionClosed = onConnectionClosed;
    }

    public async Task RunAsync(string pipeShortName, CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var token = linked.Token;
        var finished = System.Threading.Channels.Channel.CreateUnbounded<NamedPipeServerStream>();
        var running = new ConcurrentDictionary<Task, byte>();
        var idle = new Stack<NamedPipeServerStream>();      // disconnected, healthy, not listening
        var served = new HashSet<NamedPipeServerStream>();  // <= _maxConnections, each running a ChannelConnection
        var broken = new List<NamedPipeServerStream>();     // Disconnect() threw; kept open only for ownership
        NamedPipeServerStream? listening = null;
        Task? listenTask = null;
        NamedPipeServerStream? held = null;
        Task? backoff = null;
        var growDelay = _initialBackoff;
        var readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();

        void AssertDisjoint()
        {
#if DEBUG
            var every = idle.Concat(served).Concat(broken).ToList();
            if (listening is not null) every.Add(listening);
            if (held is not null) every.Add(held);
            System.Diagnostics.Debug.Assert(every.Distinct(ReferenceEqualityComparer.Instance).Count() == every.Count,
                "pipe instance is in two collections");
#endif
        }

        int Total() => idle.Count + served.Count + broken.Count + (listening is null ? 0 : 1) + (held is null ? 0 : 1);

        void Listen(NamedPipeServerStream stream)
        {
            listening = stream;
            listenTask = stream.WaitForConnectionAsync(token);
        }

        void RetireBroken()
        {
            while (broken.Count > 0 && Total() - broken.Count >= 1)
            {
                var b = broken[^1];
                broken.RemoveAt(broken.Count - 1);
                try { _dispose(b); } catch (Exception) { }
            }
        }

        void EnsureListener()
        {
            if (listening is not null || held is not null) return;
            if (idle.Count > 0)
            {
                var next = idle.Pop();
                try { Listen(next); }
                catch (Exception ex) { SafeLog(ex.GetType().Name, reset: true); broken.Add(next); EnsureListener(); }
                return;
            }
            if (backoff is not null || Total() - broken.Count >= _maxConnections + 1) return; // backoff gates growth only
            try
            {
                var created = _factory.Create(pipeShortName, false);
                growDelay = _initialBackoff;
                Listen(created);
                RetireBroken();
            }
            catch (Exception ex)
            {
                SafeLog(ex.GetType().Name, reset: false);
                backoff = Task.Delay(growDelay, token);
                growDelay = TimeSpan.FromTicks(Math.Min(MaxBackoff.Ticks, growDelay.Ticks * 2));
            }
        }

        void Serve(NamedPipeServerStream stream)
        {
            served.Add(stream);
            var ctx = new ConnectionContext(Guid.NewGuid().ToString("N"), SafePeerId(stream));
            var task = RunConnectionAsync(stream, ctx, finished.Writer, token);
            running.TryAdd(task, 0);
            _ = task.ContinueWith(t => running.TryRemove(t, out _), TaskScheduler.Default);
        }

        // Healthy instances go back to idle and are never disposed here.
        void Reset(NamedPipeServerStream stream)
        {
            try { _disconnect(stream); idle.Push(stream); }
            catch (Exception ex) { SafeLog(ex.GetType().Name, reset: true); broken.Add(stream); }
        }

        var all = new List<NamedPipeServerStream>();
        try
        {
            NamedPipeServerStream firstInstance;
            try { firstInstance = _factory.Create(pipeShortName, true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                throw new PipeNameInUseException(ex);
            }
            idle.Push(firstInstance);
            EnsureListener();
            if (_onFirstInstance is not null && !_onFirstInstance()) return;

            while (!token.IsCancellationRequested)
            {
                var waits = new List<Task>(3) { readWait };
                if (listenTask is not null) waits.Add(listenTask);
                if (backoff is not null) waits.Add(backoff);
                await Task.WhenAny(waits).ConfigureAwait(false);
                if (token.IsCancellationRequested) break;

                if (readWait.IsCompleted)
                {
                    while (finished.Reader.TryRead(out var done))
                    {
                        served.Remove(done);
                        Reset(done);
                        if (held is not null)
                        {
                            var promoted = held;
                            held = null;
                            Serve(promoted);
                        }
                    }
                    readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();
                }

                if (backoff is { IsCompleted: true }) backoff = null;

                if (listenTask is { IsCompleted: true } && listening is not null)
                {
                    var accepted = listening;
                    var ok = listenTask.IsCompletedSuccessfully;
                    listening = null;
                    listenTask = null;
                    if (!ok) Reset(accepted); // a client that vanished while connecting
                    else if (served.Count < _maxConnections) Serve(accepted);
                    else held = accepted;
                }

                EnsureListener();
                AssertDisjoint();
            }
        }
        finally
        {
            linked.Cancel();
            try { await Task.WhenAll(running.Keys).ConfigureAwait(false); } catch (Exception) { }
            // Finished instances are still in `served`; one instance, one collection: de-duplicate by reference.
            all.AddRange(idle);
            all.AddRange(served);
            all.AddRange(broken);
            if (listening is not null) all.Add(listening);
            if (held is not null) all.Add(held);
            foreach (var stream in all.Distinct(ReferenceEqualityComparer.Instance).Cast<NamedPipeServerStream>())
            {
                try { _dispose(stream); } catch (Exception) { }
            }
        }
    }

    private void SafeLog(string reason, bool reset)
    {
        try
        {
            if (reset) _log.PipeInstanceResetFailed(reason);
            else _log.PipeInstanceFailed(reason);
        }
        catch (Exception) { }
    }

    private int? SafePeerId(NamedPipeServerStream stream)
    {
        try { return _peers.GetClientProcessId(stream); }
        catch (Exception) { return null; }
    }

    private async Task RunConnectionAsync(NamedPipeServerStream stream, ConnectionContext ctx,
        ChannelWriter<NamedPipeServerStream> finished, CancellationToken ct)
    {
        try
        {
            await Task.Yield();
            await _connection.RunAsync(stream, ctx, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // ChannelConnection logs its own close; reaching here means it threw instead.
            try { _log.ConnectionClosed(ctx.ConnectionId, ex is OperationCanceledException ? "Cancelled" : "InternalError"); }
            catch (Exception) { }
        }
        finally
        {
            if (_onConnectionClosed is not null)
            {
                try { _onConnectionClosed(ctx); }
                catch (Exception ex) { SafeLog(ex.GetType().Name, reset: false); }
            }
            // The accept loop recycles the instance (Disconnect + listen again); it is disposed only at shutdown.
            finished.TryWrite(stream);
        }
    }
}
