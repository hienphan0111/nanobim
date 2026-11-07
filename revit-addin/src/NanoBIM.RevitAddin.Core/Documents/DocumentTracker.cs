using System.Globalization;
using System.Text.Json.Nodes;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin.Core.Documents;

/// <summary>
/// Keeps the open-document list and pushes the full list as adapter.documents. Thread-safe; every public
/// method only takes a short lock and never waits on the network, so it is safe to call from Revit's thread.
/// Handles are opaque per-session ids supplied by the shell. Keys and titles are never logged.
/// </summary>
public sealed class DocumentTracker : ICaptureDocumentSource, IDisposable
{
    public const string Method = "adapter.documents";
    public const int MaxDocuments = 64;
    public static readonly TimeSpan DefaultDebounce = TimeSpan.FromMilliseconds(250);

    private sealed class Entry
    {
        public Entry(DerivedIdentity identity, long seq)
        {
            Identity = identity;
            Seq = seq;
        }

        public DerivedIdentity Identity { get; set; }
        public long Epoch { get; set; }
        public long Seq { get; set; }
    }

    private readonly IAdapterRequestChannel _channel;
    private readonly Guid _sessionId;
    private readonly IAdapterLog _log;
    private readonly TimeSpan _debounce;
    private readonly object _gate = new();
    private readonly Dictionary<int, Entry> _entries = new();
    private readonly Dictionary<int, ActiveViewFacts> _views = new();
    private readonly ITimer _timer;

    private int _sessionCounter;
    private long _seq;
    private int? _activeHandle;
    private bool _connected;
    private bool _dirty;
    private bool _debouncing;
    private bool _inFlight;
    private long _generation;
    private bool _disposed;

    public DocumentTracker(IAdapterRequestChannel channel, Guid sessionId, TimeProvider time, IAdapterLog log, TimeSpan? debounce = null)
    {
        _channel = channel ?? throw new ArgumentNullException(nameof(channel));
        _sessionId = sessionId;
        if (time is null) throw new ArgumentNullException(nameof(time));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        _debounce = debounce ?? DefaultDebounce;
        _timer = time.CreateTimer(_ => OnDebounceElapsed(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        _channel.HelloOk += OnHelloOk;
    }

    /// <summary>Adds or refreshes a document. Excluded documents (family, linked) are ignored and dropped if already tracked.</summary>
    public void Upsert(int handleId, DocumentFacts facts)
    {
        if (facts is null) throw new ArgumentNullException(nameof(facts));
        lock (_gate)
        {
            if (_disposed) return;
            var identity = DocumentKeyDeriver.Derive(facts, _sessionId, () => ++_sessionCounter);
            if (identity is null)
            {
                if (_entries.Remove(handleId))
                {
                    ClearActiveIfRemoved(handleId);
                    Changed();
                }
                return;
            }
            if (_entries.TryGetValue(handleId, out var existing))
            {
                // A session-only key must stay stable while the document lives.
                if (existing.Identity.IdentityKind == IdentityKind.SessionOnly && identity.IdentityKind == IdentityKind.SessionOnly)
                {
                    identity = identity with { DocumentKey = existing.Identity.DocumentKey };
                }
                existing.Identity = identity;
                existing.Seq = ++_seq;
            }
            else
            {
                _entries[handleId] = new Entry(identity, ++_seq);
            }
            Changed();
        }
    }

    public void Remove(int handleId)
    {
        lock (_gate)
        {
            if (_disposed || !_entries.Remove(handleId)) return;
            ClearActiveIfRemoved(handleId);
            Changed();
        }
    }

    public void MarkChanged(int handleId)
    {
        lock (_gate)
        {
            if (_disposed || !_entries.TryGetValue(handleId, out var entry)) return;
            entry.Epoch++;
            entry.Seq = ++_seq;
            Changed();
        }
    }

    /// <summary>The active document is the one of the last call, and only while it is tracked.</summary>
    public void SetActive(int handleId)
    {
        lock (_gate)
        {
            if (_disposed) return;
            ActivateLocked(handleId);
            Changed();
        }
    }

    /// <summary>Marks the document active and records its active view (null clears it). Strings only; no Revit objects.</summary>
    public void SetActiveView(int handleId, ActiveViewFacts? view)
    {
        lock (_gate)
        {
            if (_disposed) return;
            ActivateLocked(handleId);
            if (view is null) _views.Remove(handleId);
            else _views[handleId] = view;
            Changed();
        }
    }

    /// <summary>The recorded active view of the document with this key, or null. Takes only the short lock.</summary>
    public ActiveViewFacts? GetActiveView(string documentKey)
    {
        lock (_gate)
        {
            var match = _entries
                .Where(kv => string.Equals(kv.Value.Identity.DocumentKey, documentKey, StringComparison.Ordinal))
                .OrderByDescending(kv => kv.Value.Seq).ThenBy(kv => kv.Key)
                .Select(kv => (int?)kv.Key)
                .FirstOrDefault();
            return match is { } h && _views.TryGetValue(h, out var v) ? v : null;
        }
    }

    private void ActivateLocked(int handleId)
    {
        if (_activeHandle != handleId)
        {
            // A view belongs to the active document: drop the stale ones of every other document.
            foreach (var h in _views.Keys.Where(h => h != handleId).ToList()) _views.Remove(h);
        }
        _activeHandle = handleId;
    }

    /// <summary>Epoch and active flag for a document key, or null when it is not open. Takes only the short lock.</summary>
    public DocumentStatus? GetStatus(string documentKey)
    {
        lock (_gate)
        {
            // Same tie-break as the pushed list: the most recently changed handle wins a duplicate key.
            var match = _entries
                .Where(kv => string.Equals(kv.Value.Identity.DocumentKey, documentKey, StringComparison.Ordinal))
                .OrderByDescending(kv => kv.Value.Seq).ThenBy(kv => kv.Key)
                .Select(kv => ((int Handle, Entry Entry)?)(kv.Key, kv.Value))
                .FirstOrDefault();
            return match is { } m ? new DocumentStatus(m.Entry.Epoch, m.Handle == _activeHandle) : null;
        }
    }

    /// <summary>Handle of the document with this key (same tie-break as GetStatus), or null when it is not open.</summary>
    public int? GetHandle(string documentKey)
    {
        lock (_gate)
        {
            return _entries
                .Where(kv => string.Equals(kv.Value.Identity.DocumentKey, documentKey, StringComparison.Ordinal))
                .OrderByDescending(kv => kv.Value.Seq).ThenBy(kv => kv.Key)
                .Select(kv => (int?)kv.Key)
                .FirstOrDefault();
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        _channel.HelloOk -= OnHelloOk;
        _timer.Dispose();
    }

    private void ClearActiveIfRemoved(int handleId)
    {
        _views.Remove(handleId);
        if (_activeHandle == handleId) _activeHandle = null;
    }

    private void Changed()
    {
        _dirty = true;
        _debouncing = true;
        _timer.Change(_debounce, Timeout.InfiniteTimeSpan);
    }

    private void OnHelloOk()
    {
        JsonObject? payload;
        long generation;
        lock (_gate)
        {
            if (_disposed) return;
            // A new session: whatever was in flight on the old one is moot, and the agent knows nothing yet.
            _generation++;
            _connected = true;
            _inFlight = false;
            _dirty = true;
            payload = BeginSend(out generation);
        }
        Send(payload, generation);
    }

    private void OnDebounceElapsed()
    {
        JsonObject? payload;
        long generation;
        lock (_gate)
        {
            if (_disposed) return;
            _debouncing = false;
            payload = BeginSend(out generation);
        }
        Send(payload, generation);
    }

    private JsonObject? BeginSend(out long generation)
    {
        generation = _generation;
        if (!_connected || _inFlight || !_dirty) return null;
        _dirty = false;
        _inFlight = true;
        return BuildPayload();
    }

    private void Send(JsonObject? payload, long generation)
    {
        if (payload is null) return;
        Task<JsonObject> task;
        try
        {
            task = _channel.SendRequestAsync(Method, payload);
        }
        catch (Exception ex)
        {
            Completed(generation, ex);
            return;
        }
        task.ContinueWith(
            t => Completed(generation, t.Exception?.GetBaseException()),
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
    }

    private void Completed(long generation, Exception? error)
    {
        JsonObject? next = null;
        long nextGeneration = 0;
        lock (_gate)
        {
            if (_disposed || generation != _generation) return;
            _inFlight = false;
            if (error is not null)
            {
                // The link drops the session on a failed request; the next hello resends the full list.
                _connected = false;
                _dirty = true;
                SafeLog("warn", "documents.send_failed", error.GetType().Name);
                return;
            }
            if (!_debouncing)
            {
                next = BeginSend(out nextGeneration);
            }
        }
        Send(next, nextGeneration);
    }

    private JsonObject BuildPayload()
    {
        var items = _entries.Select(kv => (Handle: kv.Key, kv.Value)).ToList();

        // shortcut: Save As copies share ProjectInformation.UniqueId, so two handles can derive one key. Keep the most
        // recently changed and drop the rest; real lineage/conflict handling is R2-REVIT-03.
        var kept = items
            .GroupBy(i => i.Value.Identity.DocumentKey, StringComparer.Ordinal)
            .Select(g => g.OrderByDescending(i => i.Value.Seq).ThenBy(i => i.Handle).First())
            .ToList();
        if (kept.Count < items.Count)
        {
            SafeLog("warn", "documents.duplicate_keys", (items.Count - kept.Count).ToString(CultureInfo.InvariantCulture));
        }

        if (kept.Count > MaxDocuments)
        {
            SafeLog("warn", "documents.capped", kept.Count.ToString(CultureInfo.InvariantCulture));
            var active = kept.Where(i => i.Handle == _activeHandle).ToList();
            var rest = kept.Where(i => i.Handle != _activeHandle)
                .OrderByDescending(i => i.Value.Seq).ThenBy(i => i.Handle)
                .Take(MaxDocuments - active.Count);
            kept = active.Concat(rest).ToList();
        }

        var array = new JsonArray();
        foreach (var (handle, entry) in kept.OrderBy(i => i.Handle))
        {
            var item = new JsonObject
            {
                ["documentKey"] = entry.Identity.DocumentKey,
                ["identityKind"] = entry.Identity.IdentityKind.ToWire(),
                ["displayName"] = entry.Identity.DisplayName,
                ["epoch"] = entry.Epoch,
                ["active"] = handle == _activeHandle,
            };
            if (handle == _activeHandle && _views.TryGetValue(handle, out var view) && ViewCapturability.IsCapturable(view))
            {
                item["activeView"] = new JsonObject
                {
                    ["uniqueId"] = view.UniqueId,
                    ["name"] = view.Name,
                    ["viewType"] = view.ViewType,
                };
            }
            array.Add(item);
        }
        return new JsonObject { ["documents"] = array };
    }

    private void SafeLog(string level, string name, string? detail)
    {
        try
        {
            _log.Write(level, name, detail);
        }
        catch (Exception)
        {
            // logging must not break the tracker
        }
    }
}
