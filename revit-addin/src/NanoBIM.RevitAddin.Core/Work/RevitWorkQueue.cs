namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// Holds the current job. Accept runs on the network thread and only stores the job and raises the dispatcher;
/// RunSlice runs on Revit's thread and never throws.
/// </summary>
public sealed class RevitWorkQueue : IWorkSink
{
    /// <summary>shortcut: 50 ms default; measure on real models and tune (06 §32).</summary>
    public static readonly TimeSpan DefaultBudget = TimeSpan.FromMilliseconds(50);

    private readonly IRevitDispatcher _dispatcher;
    private readonly IAdapterRequestChannel _channel;
    private readonly ISnapshotReader _reader;
    private readonly IDocumentStatusSource _documents;
    private readonly TimeProvider _time;
    private readonly IAdapterLog _log;
    private readonly Action<Guid, long> _jobFinished;
    private readonly object _gate = new();
    private SnapshotJob? _current;

    public RevitWorkQueue(
        IRevitDispatcher dispatcher,
        IAdapterRequestChannel channel,
        ISnapshotReader reader,
        IDocumentStatusSource documents,
        TimeProvider time,
        IAdapterLog log,
        Action<Guid, long> jobFinished)
    {
        _dispatcher = dispatcher ?? throw new ArgumentNullException(nameof(dispatcher));
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _reader = reader ?? throw new ArgumentNullException(nameof(reader));
        _documents = documents ?? throw new ArgumentNullException(nameof(documents));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _jobFinished = jobFinished ?? throw new ArgumentNullException(nameof(jobFinished));
    }

    public void Accept(WorkItem work)
    {
        if (work is null) throw new ArgumentNullException(nameof(work));
        SnapshotJob job;
        lock (_gate)
        {
            if (_current is not null) throw new InvalidOperationException("A job is already running.");
            job = new SnapshotJob(work, _channel, _reader, _documents, _time, _log, _dispatcher.Raise, w => Finished(w));
            _current = job;
        }
        try
        {
            _dispatcher.Raise();
        }
        catch
        {
            lock (_gate) _current = null;
            throw;
        }
    }

    /// <summary>Called by the shell on Revit's thread. Never throws.</summary>
    public void RunSlice(TimeSpan budget)
    {
        SnapshotJob? job;
        lock (_gate) job = _current;
        if (job is null) return;
        job.RunSlice(budget);
    }

    private void Finished(WorkItem work)
    {
        lock (_gate) _current = null;
        try
        {
            _jobFinished(work.WorkId, work.Generation);
        }
        catch (Exception ex)
        {
            try { _log.Write("warn", "snapshot.finish_notify_failed", ex.GetType().Name); } catch (Exception) { }
        }
    }
}
