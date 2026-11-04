using System.Globalization;

namespace NanoBIM.RevitAddin.Core.Documents;

public static class DocumentKeyDeriver
{
    public const int MaxKeyLength = 512;
    private const string StandalonePrefix = "standalone:";
    // Longer ids cannot form a contract-valid key, so they are treated as missing rather than truncated.
    private static readonly int MaxUniqueIdLength = MaxKeyLength - StandalonePrefix.Length;
    public const int MaxDisplayNameLength = 255;
    public const string EmptyTitlePlaceholder = "(không tên)";

    /// <summary>Returns the identity, or null when the document is excluded (family or linked).</summary>
    public static DerivedIdentity? Derive(DocumentFacts facts, Guid sessionId, Func<int> nextSessionCounter)
    {
        if (facts is null) throw new ArgumentNullException(nameof(facts));
        if (nextSessionCounter is null) throw new ArgumentNullException(nameof(nextSessionCounter));

        if (facts.IsFamilyDocument || facts.IsLinked)
        {
            return null;
        }

        var name = ClampDisplayName(facts.Title);

        if (facts.IsModelInCloud)
        {
            if (IsPresent(facts.CloudProjectGuid) && IsPresent(facts.CloudModelGuid))
            {
                return Make($"cloud:{Fmt(facts.CloudProjectGuid!.Value)}/{Fmt(facts.CloudModelGuid!.Value)}", IdentityKind.Cloud, name);
            }
        }
        else if (facts.IsWorkshared)
        {
            if (IsPresent(facts.WorksharingCentralGuid))
            {
                return Make($"central:{Fmt(facts.WorksharingCentralGuid!.Value)}", IdentityKind.Central, name);
            }
        }
        else if (!string.IsNullOrEmpty(facts.PathName) && !string.IsNullOrWhiteSpace(facts.ProjectInformationUniqueId) && facts.ProjectInformationUniqueId!.Length <= MaxUniqueIdLength)
        {
            // shortcut: Save As copies share ProjectInformation.UniqueId; the backend conflict + lineage resolution handles it (R2-REVIT-03).
            return Make(StandalonePrefix + facts.ProjectInformationUniqueId, IdentityKind.Standalone, name);
        }

        var n = nextSessionCounter();
        return Make($"session:{Fmt(sessionId)}:{n.ToString(CultureInfo.InvariantCulture)}", IdentityKind.SessionOnly, name);
    }

    public static string ClampDisplayName(string? title)
    {
        if (title is null || string.IsNullOrWhiteSpace(title))
        {
            return EmptyTitlePlaceholder;
        }
        if (title.Length <= MaxDisplayNameLength)
        {
            return title;
        }
        var len = MaxDisplayNameLength;
        if (char.IsHighSurrogate(title[len - 1]) && char.IsLowSurrogate(title[len]))
        {
            len--;
        }
        return title.Substring(0, len);
    }

    private static bool IsPresent(Guid? g) => g.HasValue && g.Value != Guid.Empty;

    private static string Fmt(Guid g) => g.ToString("D", CultureInfo.InvariantCulture).ToLowerInvariant();

    private static DerivedIdentity Make(string key, IdentityKind kind, string name)
    {
        if (key.Length > MaxKeyLength)
        {
            throw new InvalidOperationException("documentKey exceeds 512 characters.");
        }
        return new DerivedIdentity(key, kind, name);
    }
}
