using System.Globalization;
using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>
/// One viewpoint.capture. The first RunSlice does the whole capture on Revit's thread: check document, view and
/// epoch, call the capturer, check them again, then send exactly one adapter.captureResult. A failure after the capturer ran deletes only the
/// top-level regular files it created (never directories or links); a preflight failure deletes nothing. A result whose send fails is not retried. Never throws.
/// </summary>
public sealed class CaptureJob : IWorkJob
{
    public const string ResultMethod = "adapter.captureResult";
    public const int MaxElementIds = 1000;
    public static readonly TimeSpan SendTimeout = TimeSpan.FromSeconds(30);

    private readonly CaptureWorkItem _work;
    private readonly IAdapterRequestChannel _channel;
    private readonly IViewCapturer _capturer;
    private readonly ICaptureDocumentSource _documents;
    private readonly IAdapterLog _log;
    private readonly Action<WorkItem> _done;
    private readonly object _gate = new();
    private bool _started;
    private bool _finished;
    private bool _invalidated;
    private HashSet<string>? _before;

    public CaptureJob(
        CaptureWorkItem work,
        IAdapterRequestChannel channel,
        IViewCapturer capturer,
        ICaptureDocumentSource documents,
        IAdapterLog log,
        Action<WorkItem> done)
    {
        _work = work ?? throw new ArgumentNullException(nameof(work));
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _capturer = capturer ?? throw new ArgumentNullException(nameof(capturer));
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
        JsonObject? payload = null;
        try
        {
            payload = Execute();
        }
        catch (Exception ex)
        {
            SafeLog("capture.failed", ex.GetType().Name);
            try { Cleanup(); } catch (Exception) { }
            payload = Build("FAILED", "EXPORT_FAILED", _work.Epoch, _work.Epoch, null);
        }
        lock (_gate)
        {
            if (_invalidated)
            {
                // A job of an ended session never sends; the files are the agent's to drop, but remove ours.
                try { Cleanup(); } catch (Exception) { }
                return;
            }
        }
        _ = Task.Run(() => SendAsync(payload));
    }

    private JsonObject Execute()
    {
        var status = _documents.GetStatus(_work.DocumentKey);
        var handle = _documents.GetHandle(_work.DocumentKey);
        if (status is null || handle is null) return Fail("DOCUMENT_CLOSED", _work.Epoch, _work.Epoch);
        if (!status.Active) return Fail("DOCUMENT_NOT_ACTIVE", status.Epoch, status.Epoch);
        if (_documents.GetActiveView(_work.DocumentKey)?.UniqueId != _work.ViewUniqueId)
            return Fail("VIEW_NOT_ACTIVE", status.Epoch, status.Epoch);
        if (status.Epoch != _work.Epoch) return Fail("STALE", status.Epoch, status.Epoch);

        var epochStart = status.Epoch;
        RecordListing();
        CaptureOutcome outcome;
        try
        {
            outcome = _capturer.Capture(_work, handle.Value);
        }
        catch (Exception ex)
        {
            SafeLog("capture.capturer_threw", ex.GetType().Name);
            return Fail("EXPORT_FAILED", epochStart, EpochNow(epochStart));
        }

        var after = _documents.GetStatus(_work.DocumentKey);
        if (after is null) return Fail("DOCUMENT_CLOSED", epochStart, epochStart);
        if (after.Epoch != epochStart) return Fail("STALE", epochStart, after.Epoch);
        if (_documents.GetActiveView(_work.DocumentKey)?.UniqueId != _work.ViewUniqueId)
            return Fail("VIEW_NOT_ACTIVE", epochStart, after.Epoch);
        if (outcome is null) return Fail("EXPORT_FAILED", epochStart, after.Epoch);
        if (outcome.IsFailure)
        {
            var code = CaptureOutcome.FailureCodes.Contains(outcome.FailureCode!) ? outcome.FailureCode! : "EXPORT_FAILED";
            return Fail(code, epochStart, after.Epoch);
        }
        if (!ValidFile(outcome)) return Fail("EXPORT_FAILED", epochStart, after.Epoch);
        return Build("CAPTURED", null, epochStart, after.Epoch, outcome);
    }

    private bool ValidFile(CaptureOutcome o)
    {
        var name = o.FileName;
        if (string.IsNullOrEmpty(name) || o.WidthPx < 1 || o.HeightPx < 1) return false;
        // ':' would make Path.Combine drive-relative (C:x) or name an NTFS stream.
        if (name.IndexOfAny(new[] { '/', '\\', ':' }) >= 0 || name == "." || name == "..") return false;
        return File.Exists(Path.Combine(_work.OutputDirectory, name));
    }

    private long EpochNow(long fallback) => _documents.GetStatus(_work.DocumentKey)?.Epoch ?? fallback;

    private JsonObject Fail(string code, long epochStart, long epochEnd)
    {
        try { Cleanup(); } catch (Exception ex) { SafeLog("capture.cleanup_failed", ex.GetType().Name); }
        SafeLog("capture.final", $"FAILED:{code}");
        return Build("FAILED", code, epochStart, epochEnd, null);
    }

    // Cleanup touches only capture-owned files: top-level regular files that were not listed before the capturer ran.
    // Never recurses, never deletes a directory, never touches reparse points. Null listing = capturer not called.
    private void Cleanup()
    {
        var before = _before;
        if (before is null) return;
        var dir = _work.OutputDirectory;
        if (!Directory.Exists(dir)) return;
        List<string> entries;
        try
        {
            entries = Directory.EnumerateFileSystemEntries(dir).ToList();
        }
        catch (Exception ex)
        {
            SafeLog("capture.cleanup_failed", ex.GetType().Name);
            return;
        }
        foreach (var path in entries)
        {
            try
            {
                if (before.Contains(Path.GetFileName(path))) continue;
                var attrs = new FileInfo(path).Attributes;
                if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0) continue;
                File.Delete(path);
            }
            catch (Exception ex)
            {
                SafeLog("capture.cleanup_failed", ex.GetType().Name);
            }
        }
    }

    private void RecordListing()
    {
        try
        {
            var dir = _work.OutputDirectory;
            _before = Directory.Exists(dir)
                ? new HashSet<string>(Directory.EnumerateFileSystemEntries(dir).Select(p => Path.GetFileName(p)), StringComparer.Ordinal)
                : new HashSet<string>(StringComparer.Ordinal);
        }
        catch (Exception ex)
        {
            // Without a listing nothing can be proven capture-owned, so nothing will be deleted.
            _before = null;
            SafeLog("capture.listing_failed", ex.GetType().Name);
        }
    }

    private JsonObject Build(string status, string? code, long epochStart, long epochEnd, CaptureOutcome? o)
    {
        var ids = new JsonArray();
        if (o is not null)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var id in o.ElementUniqueIds)
            {
                if (ids.Count >= MaxElementIds) break;
                if (id is not null && seen.Add(id)) ids.Add((JsonNode?)JsonValue.Create(id));
            }
        }
        var p = new JsonObject
        {
            ["workId"] = _work.WorkId.ToString("D", CultureInfo.InvariantCulture),
            ["status"] = status,
            ["documentKey"] = _work.DocumentKey,
            ["epochStart"] = epochStart,
            ["epochEnd"] = epochEnd,
            ["viewUniqueId"] = _work.ViewUniqueId,
            ["elementUniqueIds"] = ids,
        };
        if (code is not null) p["failureCode"] = code;
        if (o is not null)
        {
            p["fileName"] = o.FileName;
            p["widthPx"] = o.WidthPx;
            p["heightPx"] = o.HeightPx;
            p["camera"] = o.Camera is null ? null : CameraJson(o.Camera);
        }
        return p;
    }

    private static JsonObject Vec(CaptureVector v) => new() { ["x"] = v.X, ["y"] = v.Y, ["z"] = v.Z };

    private static JsonObject CameraJson(CaptureCamera c) => new()
    {
        ["eye"] = Vec(c.Eye),
        ["forward"] = Vec(c.Forward),
        ["up"] = Vec(c.Up),
        ["coordinateSystem"] = "REVIT_INTERNAL",
        ["unit"] = "m",
    };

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
            // Not retried: the agent times out and deletes the directory.
            SafeLog("capture.result_send_failed", ex.GetType().Name);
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
            SafeLog("capture.done_failed", ex.GetType().Name);
        }
    }

    private void SafeLog(string name, string detail)
    {
        try { _log.Write("info", name, detail); } catch (Exception) { }
    }
}
