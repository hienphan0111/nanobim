using Autodesk.Revit.DB;
using NanoBIM.RevitAddin.Core;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin;

/// <summary>
/// Opens a view, selects elements and zooms to them. Runs on Revit's thread inside the existing ExternalEvent slice.
/// Read-only for the model: no write scope, no camera restore, never opens another document. The zoom is best-effort
/// and never part of the result. Keeps no Revit object after the call.
/// </summary>
internal sealed class RevitViewFocuser : IViewFocuser
{
    private readonly RevitSnapshotReader _host;
    private readonly Func<string, Document?> _findDocument;
    private readonly IAdapterLog _log;

    public RevitViewFocuser(RevitSnapshotReader host, Func<string, Document?> findDocument, IAdapterLog log)
    {
        _host = host;
        _findDocument = findDocument;
        _log = log;
    }

    public FocusOutcome Focus(FocusWorkItem item, int handleId)
    {
        var uidoc = _host.CurrentApp?.ActiveUIDocument;
        var doc = _findDocument(item.DocumentKey);
        if (uidoc is null || doc is null || !uidoc.Document.Equals(doc)) return FocusOutcome.Failure("TARGET_NOT_FOUND");

        var view = doc.GetElement(item.ViewUniqueId) as View;
        if (view is null) return FocusOutcome.Failure("TARGET_NOT_FOUND");
        if (view.IsTemplate ||
            !ViewCapturability.IsCapturable(new ActiveViewFacts(view.UniqueId, view.Name, view.ViewType.ToString(), view.IsTemplate)))
            return FocusOutcome.Failure("VIEW_NOT_OPENABLE");

        if (uidoc.ActiveView is null || uidoc.ActiveView.UniqueId != view.UniqueId) uidoc.ActiveView = view;

        var ids = new List<ElementId>();
        var missing = 0;
        foreach (var uniqueId in item.ElementUniqueIds)
        {
            var e = doc.GetElement(uniqueId);
            if (e is null)
            {
                missing++;
                continue;
            }
            ids.Add(e.Id);
        }
        uidoc.Selection.SetElementIds(ids);

        TryZoom(uidoc, view, ids);

        var actual = uidoc.ActiveView?.UniqueId ?? string.Empty;
        var selected = new List<string>();
        foreach (var id in uidoc.Selection.GetElementIds())
        {
            var e = doc.GetElement(id);
            if (e is not null) selected.Add(e.UniqueId);
        }
        return FocusOutcome.Success(actual, selected, missing);
    }

    private void TryZoom(Autodesk.Revit.UI.UIDocument uidoc, View view, IEnumerable<ElementId> ids)
    {
        try
        {
            // Reading geometry is part of best-effort zoom, so it must not prevent selection or its ACK.
            var boxes = new List<FocusBox?>();
            foreach (var id in ids)
            {
                var b = uidoc.Document.GetElement(id)?.get_BoundingBox(view);
                if (b is not null) boxes.Add(new FocusBox(b.Min.X, b.Min.Y, b.Min.Z, b.Max.X, b.Max.Y, b.Max.Z));
            }
            var box = FocusZoom.ZoomTarget(boxes);
            if (box is null) return;
            var activeId = uidoc.ActiveView.Id;
            foreach (var uiView in uidoc.GetOpenUIViews())
            {
                if (uiView.ViewId != activeId) continue;
                uiView.ZoomAndCenterRectangle(new XYZ(box.MinX, box.MinY, box.MinZ), new XYZ(box.MaxX, box.MaxY, box.MaxZ));
                return;
            }
        }
        catch (Exception ex)
        {
            try { _log.Write("info", "focus.zoom_failed", ex.GetType().Name); } catch (Exception) { }
        }
    }
}
