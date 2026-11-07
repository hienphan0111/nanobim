namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// Holds the current job. Accept runs on the network thread and only stores the job and raises the dispatcher;
/// RunSlice runs on Revit's thread and never throws.
/// </summary>
public sealed class RevitWorkQueue : IWorkSink
{
    /// <summary>Slice budget the shell passes to RunSlice.</summary>
    // shortcut: 50 ms default; measure on real models and tune (06 §32).
    public static readonly TimeSpan DefaultBudget = TimeSpan.FromMilliseconds(50);

    private readonly IRevitDispatcher _dispatcher;
    private readonly IAdapterRequestChannel _channel;
    private readonly ISnapshotReader _reader;
    private readonly IDocumentStatusSource _documents;
    private readonly TimeProvider _time;
    private readonly IAdapterLog _log;
    private readonly Action<Guid, long> _jobFinished;
    private readonly IViewCapturer? _capturer;
    private readonly ICaptureDocumentSource? _captureDocuments;
    private readonly IViewFocuser? _focuser;
    private readonly IFocusDocumentSource? _focusDocuments;
    private readonly object _gate = new();
    private IWorkJob? _current;

    public RevitWorkQueue(
        IRevitDispatcher dispatcher,
        IAdapterRequestChannel channel,
        ISnapshotReader reader,
        IDocumentStatusSource documents,
        TimeProvider time,
        IAdapterLog log,
        Action<Guid, long> jobFinished,
        IAdapterLinkSignals signals,
        IViewCapturer? capturer = null,
        ICaptureDocumentSource? captureDocuments = null,
        IViewFocuser? focuser = null,
        IFocusDocumentSource? focusDocuments = null)
    {
        if (signals is null) throw new ArgumentNullException(nameof(signals));
        _dispatcher = dispatcher ?? throw new ArgumentNullException(nameof(dispatcher));
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _reader = reader ?? throw new ArgumentNullException(nameof(reader));
        _documents = documents ?? throw new ArgumentNullException(nameof(documents));
        _time = time ?? throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _jobFinished = jobFinished ?? throw new ArgumentNullException(nameof(jobFinished));
        _capturer = capturer;
        _captureDocuments = captureDocuments;
        _focuser = focuser;
        _focusDocuments = focusDocuments;
        signals.SessionEnded += OnSessionEnded;
    }

    // Any job held now belongs to the ended session: it stops and sends nothing more.
    private void OnSessionEnded()
    {
        IWorkJob? job;
        lock (_gate)
        {
            job = _current;
            _current = null;
        }
        job?.Invalidate();
    }

    public void Accept(WorkItem work)
    {
        if (work is null) throw new ArgumentNullException(nameof(work));
        IWorkJob job = null!;
        IWorkJob? replaced;
        lock (_gate)
        {
            replaced = _current;
            // A running job of the same or a newer session blocks new work; a finished or older one is replaced.
            if (replaced is not null && !replaced.IsDone && replaced.Generation >= work.Generation)
                throw new InvalidOperationException("A job is already running.");
            if (work is CaptureWorkItem capture)
            {
                if (_capturer is null || _captureDocuments is null)
                    throw new InvalidOperationException("Capture is not supported.");
                job = new CaptureJob(capture, _channel, _capturer, _captureDocuments, _log, w => Finished(job, w));
            }
            else if (work is FocusWorkItem focus)
            {
                if (_focuser is null || _focusDocuments is null)
                    throw new InvalidOperationException("Focus is not supported.");
                job = new FocusJob(focus, _channel, _focuser, _focusDocuments, _log, w => Finished(job, w));
            }
            else
            {
                job = new SnapshotJob(work, _channel, _reader, _documents, _time, _log, _dispatcher.Raise, w => Finished(job, w));
            }
            _current = job;
        }
        replaced?.Invalidate();
        try
        {
            _dispatcher.Raise();
        }
        catch
        {
            lock (_gate)
            {
                if (_current == job) _current = null;
            }
            throw;
        }
    }

    /// <summary>Called by the shell on Revit's thread. Never throws.</summary>
    public void RunSlice(TimeSpan budget)
    {
        IWorkJob? job;
        lock (_gate) job = _current;
        if (job is null) return;
        job.RunSlice(budget);
    }

    private void Finished(IWorkJob job, WorkItem work)
    {
        lock (_gate)
        {
            // A late completion of an old job must not clear its replacement.
            if (_current != job) return;
            _current = null;
        }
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
