namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Result of one focus: a success with the actual view and selection, or a failure code. A plain DTO.</summary>
public sealed class FocusOutcome
{
    public static readonly IReadOnlyCollection<string> FailureCodes = new HashSet<string>(StringComparer.Ordinal)
    {
        "TARGET_NOT_FOUND", "VIEW_NOT_OPENABLE",
    };

    private FocusOutcome() { }

    public string? FailureCode { get; private init; }
    public bool IsFailure => FailureCode is not null;
    public string ActualViewUniqueId { get; private init; } = string.Empty;
    public IReadOnlyList<string> SelectedUniqueIds { get; private init; } = Array.Empty<string>();
    public int MissingElementCount { get; private init; }

    public static FocusOutcome Success(string actualViewUniqueId, IReadOnlyList<string> selectedUniqueIds, int missingElementCount)
        => new()
        {
            ActualViewUniqueId = actualViewUniqueId,
            SelectedUniqueIds = selectedUniqueIds ?? Array.Empty<string>(),
            MissingElementCount = missingElementCount,
        };

    public static FocusOutcome Failure(string failureCode)
        => new() { FailureCode = failureCode ?? throw new ArgumentNullException(nameof(failureCode)) };
}

/// <summary>Opens the view and selects the elements. Runs on Revit's thread.</summary>
public interface IViewFocuser
{
    FocusOutcome Focus(FocusWorkItem item, int handleId);
}

/// <summary>Document lookups the focus job needs. ActiveViewUniqueId reads the document's current active view on Revit's thread.</summary>
public interface IFocusDocumentSource : IDocumentStatusSource
{
    int? GetHandle(string documentKey);
    string? ActiveViewUniqueId(int handleId);
}
