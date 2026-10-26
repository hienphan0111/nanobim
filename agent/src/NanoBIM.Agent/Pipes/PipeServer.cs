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
/// Accept loop. Semantics (same on Linux and Windows):
/// <list type="bullet">
/// <item>Ownership: from the first instance until shutdown at least one server handle for the name is open. A
/// replacement listener is created before the accepted instance is served, and a finished instance is disposed only
/// after the held connection was promoted and a listener exists.</item>
/// <item>The cap of <see cref="MaxConnections"/> counts connections that are <b>served</b>, not OS-level connects.
/// A further client's connect may complete (Linux socket backlog, Windows listener instance), but its frames are not
/// read until a served connection closes; exactly one such connection is held, and no new listener is created while
/// it is held, so later clients wait in the OS backlog or block. The client's own hello deadline still applies.</item>
/// <item>Creating a replacement fails: log <c>pipe.instance_failed</c>, keep serving, retry with 1 s, 2 s, 4 s ... capped
/// at 30 s. If no handle remains open the run ends with <see cref="PipeNameInUseException"/> (exit code 3).</item>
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

    public PipeServer(IPipeFactory factory, IPeerProcessIdProvider peers, ChannelConnection connection, IChannelLog log,
        TimeSpan? initialBackoff = null)
    {
        _factory = factory ?? throw new ArgumentNullException(nameof(factory));
        _peers = peers ?? throw new ArgumentNullException(nameof(peers));
        _connection = connection ?? throw new ArgumentNullException(nameof(connection));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _initialBackoff = initialBackoff ?? TimeSpan.FromSeconds(1);
    }

    public async Task RunAsync(string pipeShortName, CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var token = linked.Token;
        var finished = System.Threading.Channels.Channel.CreateUnbounded<NamedPipeServerStream>();
        var running = new ConcurrentDictionary<Task, byte>();
        NamedPipeServerStream? listener = null;
        Task? listenTask = null;
        NamedPipeServerStream? held = null;
        Task? backoff = null;
        var served = 0;
        var open = 0;
        var failures = 0;
        var first = true;
        var readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();

        bool TryCreateListener()
        {
            try
            {
                var created = _factory.Create(pipeShortName, first);
                first = false;
                listener = created;
                listenTask = created.WaitForConnectionAsync(token);
                open++;
                failures = 0;
                return true;
            }
            catch (Exception ex) when (first && ex is IOException or UnauthorizedAccessException)
            {
                throw new PipeNameInUseException(ex);
            }
            catch (Exception ex)
            {
                if (first) throw;
                SafeLog(ex.GetType().Name);
                var delay = TimeSpan.FromTicks(Math.Min(MaxBackoff.Ticks, _initialBackoff.Ticks << Math.Min(failures, 20)));
                failures++;
                backoff = Task.Delay(delay, token);
                return false;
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

        try
        {
            TryCreateListener();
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
                        if (listener is null && backoff is null) TryCreateListener();
                        done.Dispose();
                        open--;
                    }
                    if (open == 0) throw new PipeNameInUseException();
                    readWait = finished.Reader.WaitToReadAsync(CancellationToken.None).AsTask();
                }

                if (backoff is { IsCompleted: true })
                {
                    backoff = null;
                    if (listener is null && held is null) TryCreateListener();
                }

                if (listenTask is { IsCompleted: true } && listener is not null)
                {
                    var accepted = listener;
                    var ok = listenTask.IsCompletedSuccessfully;
                    listener = null;
                    listenTask = null;
                    if (!ok)
                    {
                        // A client that vanished while connecting: replace first, then release the dead instance.
                        TryCreateListener();
                        accepted.Dispose();
                        open--;
                        if (open == 0) throw new PipeNameInUseException();
                    }
                    else if (served < MaxConnections)
                    {
                        TryCreateListener();
                        Serve(accepted);
                    }
                    else
                    {
                        held = accepted;
                    }
                }
            }
        }
        finally
        {
            linked.Cancel();
            try { await Task.WhenAll(running.Keys).ConfigureAwait(false); } catch (Exception) { }
            listener?.Dispose();
            held?.Dispose();
            while (finished.Reader.TryRead(out var done)) done.Dispose();
        }
    }

    private void SafeLog(string reason)
    {
        try { _log.PipeInstanceFailed(reason); } catch (Exception) { }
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
            // The accept loop disposes the handle, after promoting a held connection and ensuring a listener.
            finished.TryWrite(stream);
        }
    }
}
