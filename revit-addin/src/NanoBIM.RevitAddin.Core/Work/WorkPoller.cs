using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// Pulls work with adapter.takeWork: after hello, on adapter.workAvailable, when the job finishes, and on each
/// ping tick (covers a lost notification). Triggers coalesce: at most one takeWork is in flight, and none is
/// sent while a job runs. Runs on the network thread; hands DTOs to the sink and never touches Revit.
/// </summary>
public sealed class WorkPoller
{
    public const string WorkAvailableType = "adapter.workAvailable";
    private const string TakeWorkMethod = "adapter.takeWork";

    private readonly IAdapterRequestChannel _channel;
    private readonly IWorkSink _sink;
    private readonly IAdapterLog _log;
    private readonly object _gate = new();
    private bool _inFlight;
    private bool _again;
    private bool _jobRunning;
    private Guid _currentWorkId;
    private long _generation;
    private readonly Func<string, bool>? _isValidOutputDirectory;

    /// <param name="isValidOutputDirectory">Test seam: replaces the Windows-path check on a capture item's outputDirectory (tests run on a POSIX host). Production passes null.</param>
    public WorkPoller(IAdapterRequestChannel channel, IAdapterLinkSignals signals, IWorkSink sink, IAdapterLog log, Func<string, bool>? isValidOutputDirectory = null)
    {
        _isValidOutputDirectory = isValidOutputDirectory;
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _sink = sink ?? throw new ArgumentNullException(nameof(sink));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        if (signals is null) throw new ArgumentNullException(nameof(signals));
        channel.HelloOk += Trigger;
        signals.PingTick += Trigger;
        signals.NotificationReceived += type =>
        {
            if (type == WorkAvailableType) Trigger();
        };
        signals.SessionEnded += () =>
        {
            // The agent abandons the old job when the session ends.
            lock (_gate)
            {
                _generation++;
                _jobRunning = false;
                _again = false;
            }
        };
    }

    /// <summary>
    /// The identified job is done (any outcome); asks for the next one. A completion that is not for the current
    /// job (a stale work id, or a job from an earlier session generation) is ignored.
    /// </summary>
    public void JobFinished(Guid workId, long generation)
    {
        lock (_gate)
        {
            if (!_jobRunning || generation != _generation || workId != _currentWorkId) return;
            _jobRunning = false;
        }
        Trigger();
    }

    private void Trigger()
    {
        lock (_gate)
        {
            if (_jobRunning) return;
            if (_inFlight)
            {
                _again = true;
                return;
            }
            _inFlight = true;
        }
        _ = Task.Run(PollLoopAsync);
    }

    private async Task PollLoopAsync()
    {
        while (true)
        {
            try
            {
                await TakeOnceAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Log("warn", "work.take_failed", ex.GetType().Name);
            }
            lock (_gate)
            {
                if (!_again || _jobRunning)
                {
                    _again = false;
                    _inFlight = false;
                    return;
                }
                _again = false;
            }
        }
    }

    private async Task TakeOnceAsync()
    {
        long generation;
        Task<JsonObject> pendingReply;
        lock (_gate)
        {
            generation = _generation;
            // Queue before SessionEnded can advance the generation and permit a reconnect.
            pendingReply = _channel.SendRequestAsync(TakeWorkMethod, new JsonObject());
        }
        var reply = await pendingReply.ConfigureAwait(false);
        if (!WorkItemParser.TryParse(reply, out var parsed, _isValidOutputDirectory))
        {
            Log("warn", "work.malformed", "WORK_REPLY_INVALID");
            return;
        }
        if (parsed is null) return;
        lock (_gate)
        {
            // A reply that outlived its session is dropped: it must not reach the sink or set the running flag.
            if (generation != _generation) return;
            var work = parsed with { Generation = generation };
            _jobRunning = true;
            _currentWorkId = work.WorkId;
            try
            {
                _sink.Accept(work);
            }
            catch (Exception ex)
            {
                _jobRunning = false;
                Log("warn", "work.sink_failed", ex.GetType().Name);
            }
        }
    }

    private void Log(string level, string name, string detail)
    {
        try
        {
            _log.Write(level, name, detail);
        }
        catch (Exception)
        {
            // logging must not break the loop
        }
    }
}
