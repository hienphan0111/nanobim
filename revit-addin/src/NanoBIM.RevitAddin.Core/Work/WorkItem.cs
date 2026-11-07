using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>One unit of work from adapter.takeWork (addin-channel-work.json). A plain DTO: no Revit types.</summary>
public record WorkItem(
    Guid WorkId,
    string Kind,
    string DocumentKey,
    long Epoch,
    JsonObject Scope,
    IReadOnlyList<string> Fields,
    long MaxElements,
    long MaxBytes)
{
    /// <summary>Session generation the item was taken in; pass it back with the work id to JobFinished.</summary>
    public long Generation { get; init; }
}

/// <summary>A viewpoint.capture item (addin-channel-work.json). ElementRefs null means the current selection.</summary>
public sealed record CaptureWorkItem : WorkItem
{
    public CaptureWorkItem(
        Guid workId,
        string documentKey,
        long epoch,
        string viewUniqueId,
        IReadOnlyList<string>? elementRefs,
        string outputDirectory)
        : base(workId, KindName, documentKey, epoch, new JsonObject(), Array.Empty<string>(), 0, 0)
    {
        ViewUniqueId = viewUniqueId;
        ElementRefs = elementRefs;
        OutputDirectory = outputDirectory;
    }

    public const string KindName = "viewpoint.capture";
    public const long LimitMaxPixels = 2048;
    public const long LimitMaxBytes = 8388608;
    public const long LimitMaxElementRefs = 1000;

    public string ViewUniqueId { get; }
    public IReadOnlyList<string>? ElementRefs { get; }
    public string OutputDirectory { get; }
}

/// <summary>A viewpoint.focus item (addin-channel-work.json). ElementUniqueIds may be empty (clear the selection).</summary>
public sealed record FocusWorkItem : WorkItem
{
    public FocusWorkItem(
        Guid workId,
        string documentKey,
        long epoch,
        string viewUniqueId,
        IReadOnlyList<string> elementUniqueIds,
        bool hasCamera)
        : base(workId, KindName, documentKey, epoch, new JsonObject(), Array.Empty<string>(), 0, 0)
    {
        ViewUniqueId = viewUniqueId;
        ElementUniqueIds = elementUniqueIds;
        HasCamera = hasCamera;
    }

    public const string KindName = "viewpoint.focus";
    public const int LimitMaxElementIds = 1000;

    public string ViewUniqueId { get; }
    public IReadOnlyList<string> ElementUniqueIds { get; }
    public bool HasCamera { get; }
}
