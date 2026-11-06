namespace NanoBIM.RevitAddin.Core.Work;

public readonly record struct CaptureVector(double X, double Y, double Z);

/// <summary>Camera of a 3D view in metres, REVIT_INTERNAL coordinates (viewpoint.json target.camera).</summary>
public sealed record CaptureCamera(CaptureVector Eye, CaptureVector Forward, CaptureVector Up);

/// <summary>Result of one capture: a success with the written file, or a failure code. A plain DTO.</summary>
public sealed class CaptureOutcome
{
    public static readonly IReadOnlyCollection<string> FailureCodes = new HashSet<string>(StringComparer.Ordinal)
    {
        "DOCUMENT_NOT_ACTIVE", "VIEW_NOT_ACTIVE", "VIEW_NOT_CAPTURABLE", "EXPORT_FAILED", "TOO_LARGE",
    };

    private CaptureOutcome() { }

    public string? FailureCode { get; private init; }
    public bool IsFailure => FailureCode is not null;
    public string FileName { get; private init; } = string.Empty;
    public int WidthPx { get; private init; }
    public int HeightPx { get; private init; }
    public CaptureCamera? Camera { get; private init; }
    public IReadOnlyList<string> ElementUniqueIds { get; private init; } = Array.Empty<string>();

    public static CaptureOutcome Success(string fileName, int widthPx, int heightPx, CaptureCamera? camera, IReadOnlyList<string> elementUniqueIds)
        => new() { FileName = fileName, WidthPx = widthPx, HeightPx = heightPx, Camera = camera, ElementUniqueIds = elementUniqueIds ?? Array.Empty<string>() };

    public static CaptureOutcome Failure(string failureCode)
        => new() { FailureCode = failureCode ?? throw new ArgumentNullException(nameof(failureCode)) };
}

/// <summary>Exports the view as a PNG into the item's output directory. Runs on Revit's thread.</summary>
public interface IViewCapturer
{
    CaptureOutcome Capture(CaptureWorkItem item, int handleId);
}

/// <summary>Document lookups the capture job needs; implemented by DocumentTracker.</summary>
public interface ICaptureDocumentSource : IDocumentStatusSource
{
    Documents.ActiveViewFacts? GetActiveView(string documentKey);
    int? GetHandle(string documentKey);
}

/// <summary>A job the queue holds: one at a time, fenced by session generation.</summary>
public interface IWorkJob
{
    long Generation { get; }
    bool IsDone { get; }
    void Invalidate();
    void RunSlice(TimeSpan budget);
}
