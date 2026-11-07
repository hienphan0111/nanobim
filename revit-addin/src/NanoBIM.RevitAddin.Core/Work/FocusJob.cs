using System.Globalization;
using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// One viewpoint.focus. The first RunSlice does the whole focus on Revit's thread: check document, active flag and
/// epoch, call the focuser, re-read document, epoch and the active view, then send exactly one adapter.focusResult.
/// Writes no files, so there is nothing to clean up. A result whose send fails is not retried. Never throws.
/// </summary>
public sealed class FocusJob : IWorkJob
{
    public const string ResultMethod = "adapter.focusResult";
    public const int MaxSelectedIds = FocusWorkItem.LimitMaxElementIds;
    public static readonly TimeSpan SendTimeout = TimeSpan.FromSeconds(30);

    private readonly FocusWorkItem _work;
    private readonly IAdapterRequestChannel _channel;
    private readonly IViewFocuser _focuser;
    private readonly IFocusDocumentSource _documents;
    private readonly IAdapterLog _log;
    private readonly Action<WorkItem> _done;
    private readonly object _gate = new();
    private bool _started;
    private bool _finished;
    private bool _invalidated;

    public FocusJob(
        FocusWorkItem work,
        IAdapterRequestChannel channel,
        IViewFocuser focuser,
        IFocusDocumentSource documents,
        IAdapterLog log,
        Action<WorkItem> done)
    {
        _work = work ?? throw new ArgumentNullException(nameof(work));
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _focuser = focuser ?? throw new ArgumentNullException(nameof(focuser));
        _documents = documents ?? throw new ArgumentNullException(nameof(documents));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _done = done ?? throw new ArgumentNullException(nameof(done));
    }

    public long Generation => _work.Generation;

    public bool IsDone
    {
        get { lock (_gate) return _finished; }
    }

    /// <summary>The session ended: send nothing and report no completion.</summary>
    public void Invalidate()
    {
        lock (_gate)
        {
            _invalidated = true;
            _finished = true;
        }
    }

    public void RunSlice(TimeSpan budget)
    {
        lock (_gate)
        {
            if (_started || _finished) return;
            _started = true;
        }
        JsonObject payload;
        try
        {
            payload = Execute();
        }
        catch (Exception ex)
        {
            SafeLog("focus.failed", ex.GetType().Name);
            payload = Build("FAILED", "VIEW_NOT_OPENABLE", _work.Epoch, null);
        }
        lock (_gate)
        {
            if (_invalidated) return;
        }
        _ = Task.Run(() => SendAsync(payload));
    }

    private JsonObject Execute()
    {
        var status = _documents.GetStatus(_work.DocumentKey);
        var handle = _documents.GetHandle(_work.DocumentKey);
        if (status is null || handle is null) return Fail("DOCUMENT_CLOSED", _work.Epoch, null);
        if (!status.Active) return Fail("DOCUMENT_NOT_ACTIVE", status.Epoch, null);
        if (status.Epoch != _work.Epoch) return Fail("STALE", status.Epoch, null);

        FocusOutcome? outcome;
        try
        {
            outcome = _focuser.Focus(_work, handle.Value);
        }
        catch (Exception ex)
        {
            SafeLog("focus.focuser_threw", ex.GetType().Name);
            return Fail("VIEW_NOT_OPENABLE", status.Epoch, null);
        }

        var after = _documents.GetStatus(_work.DocumentKey);
        if (after is null) return Fail("DOCUMENT_CLOSED", status.Epoch, null);
        if (!after.Active) return Fail("DOCUMENT_NOT_ACTIVE", after.Epoch, null);
        if (after.Epoch != status.Epoch) return Fail("STALE", after.Epoch, null);
        if (outcome is null) return Fail("VIEW_NOT_OPENABLE", after.Epoch, null);
        if (outcome.IsFailure)
        {
            var code = FocusOutcome.FailureCodes.Contains(outcome.FailureCode!) ? outcome.FailureCode! : "VIEW_NOT_OPENABLE";
            return Fail(code, after.Epoch, null);
        }
        // The focuser's own report is not trusted: read the view the document really has now.
        if (_documents.ActiveViewUniqueId(handle.Value) != _work.ViewUniqueId)
            return Fail("VIEW_NOT_ACTIVE", after.Epoch, outcome);
        if (string.IsNullOrEmpty(outcome.ActualViewUniqueId)) return Fail("VIEW_NOT_ACTIVE", after.Epoch, outcome);
        SafeLog("focus.final", "APPLIED");
        return Build("APPLIED", null, after.Epoch, outcome);
    }

    private JsonObject Fail(string code, long epoch, FocusOutcome? outcome)
    {
        SafeLog("focus.final", $"FAILED:{code}");
        return Build("FAILED", code, epoch, outcome);
    }

    private JsonObject Build(string status, string? code, long epoch, FocusOutcome? o)
    {
        var applied = status == "APPLIED";
        var ids = new JsonArray();
        if (applied && o is not null)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var id in o.SelectedUniqueIds)
            {
                if (ids.Count >= MaxSelectedIds) break;
                if (!string.IsNullOrEmpty(id) && seen.Add(id)) ids.Add((JsonNode?)JsonValue.Create(id));
            }
        }
        var missing = o is { IsFailure: false } ? Math.Max(0, o.MissingElementCount) : 0;
        var warnings = new JsonArray();
        if (o is { IsFailure: false })
        {
            if (_work.HasCamera) warnings.Add((JsonNode?)JsonValue.Create("CAMERA_NOT_RESTORED"));
            if (missing > 0) warnings.Add((JsonNode?)JsonValue.Create("ELEMENTS_NOT_FOUND"));
        }
        var p = new JsonObject
        {
            ["workId"] = _work.WorkId.ToString("D", CultureInfo.InvariantCulture),
            ["status"] = status,
            ["documentKey"] = _work.DocumentKey,
            ["epoch"] = epoch,
            ["selectedUniqueIds"] = ids,
            ["warnings"] = warnings,
            ["missingElementCount"] = missing,
        };
        if (code is not null) p["failureCode"] = code;
        if (applied && o is not null) p["actualViewUniqueId"] = o.ActualViewUniqueId;
        return p;
    }

    private async Task SendAsync(JsonObject payload)
    {
        try
        {
            using var cts = new CancellationTokenSource(SendTimeout);
            Task<JsonObject> pending;
            lock (_gate)
            {
                // Queued under the gate so Invalidate cannot slip in between the check and the send.
                if (_invalidated) return;
                pending = _channel.SendRequestAsync(ResultMethod, payload, cts.Token);
            }
            await pending.ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            SafeLog("focus.result_send_failed", ex.GetType().Name);
        }
        lock (_gate)
        {
            if (_invalidated) return;
            _finished = true;
        }
        try
        {
            _done(_work);
        }
        catch (Exception ex)
        {
            SafeLog("focus.done_failed", ex.GetType().Name);
        }
    }

    private void SafeLog(string name, string detail)
    {
        try { _log.Write("info", name, detail); } catch (Exception) { }
    }
}
