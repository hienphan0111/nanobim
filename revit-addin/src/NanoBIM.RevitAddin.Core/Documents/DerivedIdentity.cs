namespace NanoBIM.RevitAddin.Core.Documents;

public enum IdentityKind
{
    Standalone,
    Central,
    Cloud,
    SessionOnly,
}

public static class IdentityKindExtensions
{
    /// <summary>Wire value of the contract enum (STANDALONE|CENTRAL|CLOUD|SESSION_ONLY).</summary>
    public static string ToWire(this IdentityKind kind) => kind switch
    {
        IdentityKind.Standalone => "STANDALONE",
        IdentityKind.Central => "CENTRAL",
        IdentityKind.Cloud => "CLOUD",
        IdentityKind.SessionOnly => "SESSION_ONLY",
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };
}

public sealed record DerivedIdentity(string DocumentKey, IdentityKind IdentityKind, string DisplayName);
