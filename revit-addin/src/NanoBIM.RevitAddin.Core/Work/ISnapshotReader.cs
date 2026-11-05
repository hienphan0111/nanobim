using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>One parameter value. Value is null, string, bool, int, long or double.</summary>
public sealed record ParameterDto(string ParameterIdentity, object? Value, string? Unit = null);

/// <summary>One element in snapshot-page.json element shape. No Revit types.</summary>
public sealed record ElementDto(string UniqueId, string DocumentKey, IReadOnlyList<string> LinkInstancePath, IReadOnlyList<ParameterDto> Parameters);

/// <summary>Outcome of Resolve: refs and the expected count, or a failure code (never a message with values).</summary>
public sealed class ResolveResult
{
    private ResolveResult(IReadOnlyList<string> refs, long expected, string? failure)
    {
        Refs = refs;
        Expected = expected;
        FailureCode = failure;
    }

    public IReadOnlyList<string> Refs { get; }
    public long Expected { get; }
    public string? FailureCode { get; }
    public bool IsFailure => FailureCode is not null;

    public static ResolveResult Ok(IReadOnlyList<string> refs, long? expected = null) => new(refs, expected ?? refs.Count, null);

    public static ResolveResult Failure(string code) => new(Array.Empty<string>(), 0, code);
}

/// <summary>Outcome of Read: an element or a failure code.</summary>
public sealed class ReadResult
{
    private ReadResult(ElementDto? element, string? failure)
    {
        Element = element;
        FailureCode = failure;
    }

    public ElementDto? Element { get; }
    public string? FailureCode { get; }

    public static ReadResult Ok(ElementDto element) => new(element ?? throw new ArgumentNullException(nameof(element)), null);

    public static ReadResult ReadFailure(string code) => new(null, code);
}

/// <summary>The Revit-facing port. Called only on Revit's thread, from RunSlice.</summary>
public interface ISnapshotReader
{
    /// <summary>True when name (without the "builtin:" prefix) is a known BuiltInParameter.</summary>
    bool IsKnownBuiltin(string name);

    ResolveResult Resolve(JsonObject scope, string documentKey);

    ReadResult Read(string elementRef, IReadOnlyList<string> fields);
}
