using System.Collections.Concurrent;
using System.IO.Pipes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Logging;

namespace NanoBIM.Agent.Pipes;

/// <summary>The first pipe instance could not be created because the name is already taken (squatting or a second agent).</summary>
public sealed class PipeNameInUseException(Exception inner)
    : Exception("pipe name is already in use", inner);

public sealed class PipeServer
{
    public const int MaxConnections = 4;
    private static readonly TimeSpan RetryDelay = TimeSpan.FromMilliseconds(100);

    private readonly IPipeFactory _factory;
    private readonly IPeerProcessIdProvider _peers;
    private readonly ChannelConnection _connection;
    private readonly IChannelLog _log;

    public PipeServer(IPipeFactory factory, IPeerProcessIdProvider peers, ChannelConnection connection, IChannelLog log)
    {
        _factory = factory ?? throw new ArgumentNullException(nameof(factory));
        _peers = peers ?? throw new ArgumentNullException(nameof(peers));
        _connection = connection ?? throw new ArgumentNullException(nameof(connection));
        _log = log ?? throw new ArgumentNullException(nameof(log));
    }

    public async Task RunAsync(string pipeShortName, CancellationToken ct)
    {
        using var slots = new SemaphoreSlim(MaxConnections, MaxConnections);
        var running = new ConcurrentDictionary<Task, byte>();
        var first = true;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                await slots.WaitAsync(ct).ConfigureAwait(false);
                var handedOff = false;
                NamedPipeServerStream? stream = null;
                try
                {
                    try
                    {
                        stream = _factory.Create(pipeShortName, first);
                    }
                    catch (Exception ex) when (first && ex is IOException or UnauthorizedAccessException)
                    {
                        throw new PipeNameInUseException(ex);
                    }
                    first = false;
                    await stream.WaitForConnectionAsync(ct).ConfigureAwait(false);
                    var ctx = new ConnectionContext(Guid.NewGuid().ToString("N"), SafePeerId(stream));
                    var task = RunConnectionAsync(stream, ctx, slots, ct);
                    handedOff = true;
                    running.TryAdd(task, 0);
                    _ = task.ContinueWith(t => running.TryRemove(t, out _), TaskScheduler.Default);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (PipeNameInUseException)
                {
                    throw;
                }
                catch (Exception)
                {
                    // A client that vanished while connecting, or a transient create failure: keep accepting.
                    try { await Task.Delay(RetryDelay, ct).ConfigureAwait(false); }
                    catch (OperationCanceledException) { break; }
                }
                finally
                {
                    if (!handedOff)
                    {
                        stream?.Dispose();
                        slots.Release();
                    }
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
        finally
        {
            await Task.WhenAll(running.Keys).ConfigureAwait(false);
        }
    }

    private int? SafePeerId(NamedPipeServerStream stream)
    {
        try { return _peers.GetClientProcessId(stream); }
        catch (Exception) { return null; }
    }

    private async Task RunConnectionAsync(NamedPipeServerStream stream, ConnectionContext ctx, SemaphoreSlim slots, CancellationToken ct)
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
            try { await stream.DisposeAsync().ConfigureAwait(false); } catch (Exception) { }
            slots.Release();
        }
    }
}
