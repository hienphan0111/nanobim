namespace NanoBIM.RevitAddin.Core.Documents;

/// <summary>Plain facts the Revit shell reads from a document. No Revit types; derivation only reads.</summary>
public sealed record DocumentFacts
{
    public bool IsFamilyDocument { get; init; }
    public bool IsLinked { get; init; }
    public bool IsModelInCloud { get; init; }
    public Guid? CloudProjectGuid { get; init; }
    public Guid? CloudModelGuid { get; init; }
    public bool IsWorkshared { get; init; }
    public Guid? WorksharingCentralGuid { get; init; }

    /// <summary>Only used as "saved or not"; never stored or put in a key.</summary>
    public string? PathName { get; init; }

    public string? ProjectInformationUniqueId { get; init; }
    public string? Title { get; init; }
}
