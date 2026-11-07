using Autodesk.Revit.DB;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin;

/// <summary>
/// Exports the active view as a PNG. Runs on Revit's thread inside the existing ExternalEvent slice
/// (between the reader's Enter and Leave). Read-only: it changes nothing in the model and keeps no Revit object.
/// </summary>
internal sealed class RevitViewCapturer : IViewCapturer
{
    private const int PixelSize = (int)CaptureWorkItem.LimitMaxPixels;

    private readonly RevitSnapshotReader _host;
    private readonly Func<string, Document?> _findDocument;

    public RevitViewCapturer(RevitSnapshotReader host, Func<string, Document?> findDocument)
    {
        _host = host;
        _findDocument = findDocument;
    }

    public CaptureOutcome Capture(CaptureWorkItem item, int handleId)
    {
        var uidoc = _host.CurrentApp?.ActiveUIDocument;
        var doc = _findDocument(item.DocumentKey);
        if (uidoc is null || doc is null || !uidoc.Document.Equals(doc)) return CaptureOutcome.Failure("DOCUMENT_NOT_ACTIVE");

        var view = uidoc.ActiveView;
        if (view is null || view.UniqueId != item.ViewUniqueId) return CaptureOutcome.Failure("VIEW_NOT_ACTIVE");
        if (!ViewCapturability.IsCapturable(new ActiveViewFacts(view.UniqueId, view.Name, view.ViewType.ToString(), view.IsTemplate)))
            return CaptureOutcome.Failure("VIEW_NOT_CAPTURABLE");

        var options = new ImageExportOptions
        {
            ExportRange = ExportRange.SetOfViews,
            ZoomType = ZoomFitType.FitToPage,
            FitDirection = FitDirectionType.Horizontal,
            PixelSize = PixelSize,
            HLRandWFViewsFileType = ImageFileType.PNG,
            ShadowViewsFileType = ImageFileType.PNG,
            FilePath = Path.Combine(item.OutputDirectory, "capture"),
        };
        options.SetViewsAndSheets(new List<ElementId> { view.Id });
        doc.ExportImage(options);

        var picked = CaptureOutputPicker.Pick(item.OutputDirectory, CaptureWorkItem.LimitMaxBytes);
        if (picked.IsFailure) return CaptureOutcome.Failure(picked.FailureCode!);
        if (!PngHeader.TryReadSize(Path.Combine(item.OutputDirectory, picked.FileName!), out var width, out var height))
            return CaptureOutcome.Failure("EXPORT_FAILED");

        var camera = ReadCamera(view);

        var ids = new List<string>();
        if (item.ElementRefs is null)
        {
            var selected = uidoc.Selection.GetElementIds();
            if (selected.Count > CaptureWorkItem.LimitMaxElementRefs) return CaptureOutcome.Failure("TOO_LARGE");
            foreach (var id in selected)
            {
                var e = doc.GetElement(id);
                if (e is not null) ids.Add(e.UniqueId);
            }
        }
        else
        {
            foreach (var r in item.ElementRefs)
            {
                var e = doc.GetElement(r);
                if (e is not null) ids.Add(e.UniqueId);
            }
        }
        return CaptureOutcome.Success(picked.FileName!, width, height, camera, ids);
    }

    private static CaptureCamera? ReadCamera(View view)
    {
        if (view is not View3D v3) return null;
        var o = v3.GetOrientation();
        return CaptureCameraConverter.ToMetres(
            ToVec(o.EyePosition),
            ToVec(o.ForwardDirection),
            ToVec(o.UpDirection),
            f => UnitUtils.ConvertFromInternalUnits(f, UnitTypeId.Meters));
    }

    private static CaptureVector ToVec(XYZ v) => new(v.X, v.Y, v.Z);
}
