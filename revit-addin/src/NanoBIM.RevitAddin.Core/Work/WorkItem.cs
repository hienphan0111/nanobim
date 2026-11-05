using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>One unit of work from adapter.takeWork (addin-channel-work.json). A plain DTO: no Revit types.</summary>
public sealed record WorkItem(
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
