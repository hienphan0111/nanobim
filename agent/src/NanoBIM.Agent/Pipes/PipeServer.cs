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
/// Accept loop over a pool of at most <see cref="MaxConnections"/> + 1 instances (up to 4 served, 1 listening or held).
/// Semantics (same on Linux and Windows):
/// <list type="bullet">
/// <item>Ownership: the first instance is created at startup (<c>FirstPipeInstance</c> on Windows; failure ends the run
/// with <see cref="PipeNameInUseException"/>, exit code 3). Instances are recycled: a finished connection's instance is
/// <c>Disconnect()</c>ed and listens again. Instances are disposed only at shutdown, plus a surplus idle one or a
/// broken one when another instance remains open; the last open handle is never disposed while the server runs.</item>
/// <item>The cap of <see cref="MaxConnections"/> counts connections that are <b>served</b>, not OS-level connects.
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
    private static readonly TimeSpan MaxBackoff = TimeSpan.FromSeconds(30);

    private readonly IPipeFactory _factory;
    private readonly IPeerProcessIdProvider _peers;
    private readonly ChannelConnection _connection;
    private readonly IChannelLog _log;
    private readonly TimeSpan _initialBackoff;
    private readonly Action<NamedPipeServerStream> _disconnect;
    private readonly Action<NamedPipeServerStream> _dispose;

    /// <param name="disconnect">Seam for tests (<c>NamedPipeServerStream</c> is sealed); defaults to <c>stream.Disconnect()</c>.</param>
    /// <param name="dispose">Seam for tests to record real disposals; defaults to <c>stream.Dispose()</c>.</param>
    public PipeServer(IPipeFactory factory, IPeerProcessIdProvider peers, ChannelConnection connection, IChannelLog log,
        TimeSpan? initialBackoff = null, Action<NamedPipeServerStream>? disconnect = null, Action<NamedPipeServerStream>? dispose = null)
    {
        _factory = factory ?? throw new ArgumentNullException(nameof(factory));
        _peers = peers ?? throw new ArgumentNullException(nameof(peers));
        _connection = connection ?? throw new ArgumentNullException(nameof(connection));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _initialBackoff = initialBackoff ?? TimeSpan.FromSeconds(1);
        _disconnect = disconnect ?? (s => s.Disconnect());
        _dispose = dispose ?? (s => s.Dispose());
    }

    public async Task RunAsync(string pipeShortName, CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var token = linked.Token;
        var finished = System.Threading.Channels.Channel.CreateUnbounded<NamedPipeServerStream>();
        var running = new ConcurrentDictionary<Task, byte>();
        var instances = new HashSet<NamedPipeServerStream>();
        NamedPipeServerStream? listener = null;
        Task? listenTask = null;
        NamedPipeServerStream? held = null;
        NamedPipeServerStream? broken = null; // the last open instance whose reset failed; retried with back-off
        Task? backoff = null;
        var served = 0;
        var failures = 0;
        var readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();

        void ScheduleBackoff()
        {
            var delay = TimeSpan.FromTicks(Math.Min(MaxBackoff.Ticks, _initialBackoff.Ticks << Math.Min(failures, 20)));
            failures++;
            backoff = Task.Delay(delay, token);
        }

        // Puts an idle, disconnected instance into the listening state. False: the instance is unusable.
        bool StartListen(NamedPipeServerStream stream)
        {
            try
            {
                listenTask = stream.WaitForConnectionAsync(token);
                listener = stream;
                return true;
            }
            catch (Exception ex)
            {
                SafeLog(ex.GetType().Name, reset: true);
                return false;
            }
        }

        // A reset failed: drop the instance unless it is the last open handle.
        void Discard(NamedPipeServerStream stream)
        {
            if (instances.Count > 1)
            {
                instances.Remove(stream);
                try { _dispose(stream); } catch (Exception) { }
            }
            else
            {
                broken = stream;
                if (backoff is null) ScheduleBackoff();
            }
        }

        // Disconnects a finished instance and makes it the listener, or promotes the held connection first.
        void Recycle(NamedPipeServerStream stream)
        {
            try { _disconnect(stream); }
            catch (Exception ex)
            {
                SafeLog(ex.GetType().Name, reset: true);
                Discard(stream);
                return;
            }
            if (listener is null && !StartListen(stream)) Discard(stream);
            else if (listener != stream)
            {
                // A listener already exists (pool grew meanwhile): this instance is surplus, another handle stays open.
                instances.Remove(stream);
                try { _dispose(stream); } catch (Exception) { }
            }
        }

        void Serve(NamedPipeServerStream stream)
        {
            served++;
            var ctx = new ConnectionContext(Guid.NewGuid().ToString("N"), SafePeerId(stream));
            var task = RunConnectionAsync(stream, ctx, finished.Writer, token);
            running.TryAdd(task, 0);
            _ = task.ContinueWith(t => running.TryRemove(t, out _), TaskScheduler.Default);
        }

        // Guarantees a listener unless a connection is held or a back-off is pending.
        void EnsureListener()
        {
            if (listener is not null || held is not null || backoff is not null) return;
            if (broken is not null)
            {
                var b = broken;
                broken = null;
                try { _disconnect(b); }
                catch (Exception ex) { SafeLog(ex.GetType().Name, reset: true); broken = b; ScheduleBackoff(); return; }
                if (StartListen(b)) { failures = 0; return; }
                broken = b;
                ScheduleBackoff();
                return;
            }
            if (instances.Count >= MaxConnections + 1) return;
            try
            {
                var created = _factory.Create(pipeShortName, false);
                instances.Add(created);
                failures = 0;
                if (!StartListen(created)) Discard(created);
            }
            catch (Exception ex)
            {
                SafeLog(ex.GetType().Name, reset: false);
                ScheduleBackoff();
            }
        }

        try
        {
            NamedPipeServerStream firstInstance;
            try { firstInstance = _factory.Create(pipeShortName, true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                throw new PipeNameInUseException(ex);
            }
            instances.Add(firstInstance);
            if (!StartListen(firstInstance)) Discard(firstInstance);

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
                        served--;
                        if (held is not null)
                        {
                            var promoted = held;
                            held = null;
                            Serve(promoted);
                        }
                        Recycle(done);
                    }
                    readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();
                }

                if (backoff is { IsCompleted: true }) backoff = null;

                if (listenTask is { IsCompleted: true } && listener is not null)
                {
                    var accepted = listener;
                    var ok = listenTask.IsCompletedSuccessfully;
                    listener = null;
                    listenTask = null;
                    if (!ok) Recycle(accepted); // a client that vanished while connecting
                    else if (served < MaxConnections) Serve(accepted);
                    else held = accepted;
                }

                EnsureListener();
            }
        }
        finally
        {
            linked.Cancel();
            try { await Task.WhenAll(running.Keys).ConfigureAwait(false); } catch (Exception) { }
            while (finished.Reader.TryRead(out _)) { }
            foreach (var stream in instances) { try { _dispose(stream); } catch (Exception) { } }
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
            // The accept loop recycles the instance (Disconnect + listen again); it is disposed only at shutdown.
            finished.TryWrite(stream);
        }
    }
}
