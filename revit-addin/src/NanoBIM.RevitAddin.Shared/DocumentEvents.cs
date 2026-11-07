using Autodesk.Revit.ApplicationServices;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using NanoBIM.RevitAddin.Core;
using NanoBIM.RevitAddin.Core.Documents;

namespace NanoBIM.RevitAddin;

/// <summary>
/// Feeds DocumentTracker from Revit document and view events. Handlers only read DocumentFacts fields (never write to the
/// model), never wait and never do I/O on Revit's thread; on failure they log the exception type name only.
/// Created inside App's NoInlining start path and held by App as IDisposable, so App has no Core-typed field.
/// </summary>
internal sealed class DocumentEvents : IDisposable
{
    private readonly UIControlledApplication _ui;
    private readonly ControlledApplication _app;
    private readonly DocumentTracker _tracker;
    private readonly IAdapterLog _log;
    // Keyed by Revit's Document.Equals/GetHashCode: Revit hands out distinct wrapper instances for the same open
    // document, so a reference-identity map would mint a new handle per event.
    private readonly Dictionary<Document, int> _handles = new();

    // Revit DocumentId -> (document, handle) between Closing and Closed. The document leaves _handles while it is
    // still valid (Closing) and is put back only if the close did not succeed.
    private readonly Dictionary<int, (Document Doc, int Handle)> _closing = new();
    private readonly object _gate = new();
    private int _nextHandle;
    private bool _disposed;

    public DocumentEvents(UIControlledApplication ui, DocumentTracker tracker, IAdapterLog log)
    {
        _ui = ui;
        _app = ui.ControlledApplication;
        _tracker = tracker;
        _log = log;

        _app.DocumentOpened += OnOpened;
        _app.DocumentCreated += OnCreated;
        _app.DocumentClosing += OnClosing;
        _app.DocumentClosed += OnClosed;
        _app.DocumentSavedAs += OnSavedAs;
        _app.DocumentChanged += OnChanged;
        _ui.ViewActivated += OnViewActivated;
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        _app.DocumentOpened -= OnOpened;
        _app.DocumentCreated -= OnCreated;
        _app.DocumentClosing -= OnClosing;
        _app.DocumentClosed -= OnClosed;
        _app.DocumentSavedAs -= OnSavedAs;
        _app.DocumentChanged -= OnChanged;
        _ui.ViewActivated -= OnViewActivated;
        lock (_gate)
        {
            _handles.Clear();
            _closing.Clear();
        }
        _tracker.Dispose();
    }

    /// <summary>The open document whose tracked key matches, or null. Call on Revit's thread.</summary>
    public Document? FindDocument(string documentKey)
    {
        var handle = _tracker.GetHandle(documentKey);
        if (handle is null) return null;
        lock (_gate)
        {
            foreach (var kv in _handles)
            {
                if (kv.Value == handle.Value && kv.Key.IsValidObject) return kv.Key;
            }
        }
        return null;
    }

    /// <summary>The open document with this handle, or null. Call on Revit's thread.</summary>
    public Document? FindDocumentByHandle(int handle)
    {
        lock (_gate)
        {
            foreach (var kv in _handles)
            {
                if (kv.Value == handle && kv.Key.IsValidObject) return kv.Key;
            }
        }
        return null;
    }

    private int HandleOf(Document doc)
    {
        lock (_gate)
        {
            if (!_handles.TryGetValue(doc, out var id))
            {
                id = ++_nextHandle;
                _handles.Add(doc, id);
            }
            return id;
        }
    }

    // Post events carry no usable document when the action failed or was cancelled.
    private void OnOpened(object? sender, DocumentOpenedEventArgs e) => Guarded(() => UpsertIfSucceeded(e.Status, e.Document));

    private void OnCreated(object? sender, DocumentCreatedEventArgs e) => Guarded(() => UpsertIfSucceeded(e.Status, e.Document));

    // Save As can turn a SESSION_ONLY document into STANDALONE: re-derive the key from fresh facts.
    private void OnSavedAs(object? sender, DocumentSavedAsEventArgs e) => Guarded(() => UpsertIfSucceeded(e.Status, e.Document));

    private void OnClosing(object? sender, DocumentClosingEventArgs e) => Guarded(() =>
    {
        var doc = e.Document;
        var id = HandleOf(doc);
        lock (_gate)
        {
            _handles.Remove(doc);
            _closing[e.DocumentId] = (doc, id);
        }
    });

    // DocumentClosed is raised even when the close failed or was cancelled: only a successful close removes the document.
    private void OnClosed(object? sender, DocumentClosedEventArgs e) => Guarded(() =>
    {
        (Document Doc, int Handle) pending;
        lock (_gate)
        {
            if (!_closing.TryGetValue(e.DocumentId, out pending)) return;
            _closing.Remove(e.DocumentId);
            if (e.Status != RevitAPIEventStatus.Succeeded)
            {
                _handles[pending.Doc] = pending.Handle; // still open and valid
                return;
            }
        }
        _tracker.Remove(pending.Handle);
    });

    // Fires for every transaction: only a counter is incremented here; the tracker debounces.
    private void OnChanged(object? sender, DocumentChangedEventArgs e) => Guarded(() => _tracker.MarkChanged(HandleOf(e.GetDocument())));

    private void OnViewActivated(object? sender, ViewActivatedEventArgs e) => Guarded(() => _tracker.SetActiveView(HandleOf(e.Document), ReadView(e.CurrentActiveView)));

    private void UpsertIfSucceeded(RevitAPIEventStatus status, Document? doc)
    {
        if (status != RevitAPIEventStatus.Succeeded || doc is null) return;
        var handle = HandleOf(doc);
        _tracker.Upsert(handle, ReadFacts(doc));
        // Only when this is the document the user is in; a background open has no active view.
        var active = new UIApplication(doc.Application).ActiveUIDocument;
        if (active is not null && active.Document.Equals(doc)) _tracker.SetActiveView(handle, ReadView(active.ActiveView));
    }

    private static ActiveViewFacts? ReadView(View? view) =>
        view is null ? null : new ActiveViewFacts(view.UniqueId, view.Name, view.ViewType.ToString(), view.IsTemplate);

    private static DocumentFacts ReadFacts(Document doc)
    {
        Guid? project = null, model = null;
        var inCloud = doc.IsModelInCloud;
        if (inCloud)
        {
            var path = doc.GetCloudModelPath();
            project = path.GetProjectGUID();
            model = path.GetModelGUID();
        }
        var workshared = doc.IsWorkshared;
        return new DocumentFacts
        {
            IsFamilyDocument = doc.IsFamilyDocument,
            IsLinked = doc.IsLinked,
            IsModelInCloud = inCloud,
            CloudProjectGuid = project,
            CloudModelGuid = model,
            IsWorkshared = workshared,
            WorksharingCentralGuid = workshared ? doc.WorksharingCentralGUID : null,
            PathName = doc.PathName,
            ProjectInformationUniqueId = doc.ProjectInformation?.UniqueId,
            Title = doc.Title,
        };
    }

    private void Guarded(Action body)
    {
        try
        {
            body();
        }
        catch (Exception ex)
        {
            try
            {
                _log.Write("error", "documents.event_failed", ex.GetType().Name);
            }
            catch (Exception)
            {
                // never throw into Revit
            }
        }
    }
}

/// <summary>
/// IFocusDocumentSource for FocusJob: status and handle come from the tracker; the active view is read live from
/// Revit's UIDocument (only inside a slice, so the host's CurrentApp is set).
/// </summary>
internal sealed class RevitFocusDocuments : Core.Work.IFocusDocumentSource
{
    private readonly DocumentTracker _tracker;
    private readonly RevitSnapshotReader _host;
    private readonly Func<int, Document?> _findByHandle;

    public RevitFocusDocuments(DocumentTracker tracker, RevitSnapshotReader host, Func<int, Document?> findByHandle)
    {
        _tracker = tracker;
        _host = host;
        _findByHandle = findByHandle;
    }

    public Core.Work.DocumentStatus? GetStatus(string documentKey) => _tracker.GetStatus(documentKey);

    public int? GetHandle(string documentKey) => _tracker.GetHandle(documentKey);

    public string? ActiveViewUniqueId(int handleId)
    {
        var uidoc = _host.CurrentApp?.ActiveUIDocument;
        var doc = _findByHandle(handleId);
        if (uidoc is null || doc is null || !uidoc.Document.Equals(doc)) return null;
        return uidoc.ActiveView?.UniqueId;
    }
}
