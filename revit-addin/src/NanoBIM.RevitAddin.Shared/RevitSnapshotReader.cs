using System.Text.Json.Nodes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin;

/// <summary>
/// The Revit side of a snapshot. Every method runs on Revit's thread inside RunSlice (between Enter and Leave);
/// no live Revit object is kept between calls. Failures are codes, never messages carrying values.
/// </summary>
internal sealed class RevitSnapshotReader : ISnapshotReader
{
    private readonly Func<string, Document?> _findDocument;
    private UIApplication? _app;
    private string? _documentKey; // set by Resolve for the Read calls of the same job

    public RevitSnapshotReader(Func<string, Document?> findDocument)
    {
        _findDocument = findDocument;
    }

    /// <summary>The UIApplication of the running slice; null outside Enter/Leave.</summary>
    internal UIApplication? CurrentApp => _app;

    public void Enter(UIApplication app) => _app = app;

    public void Leave() => _app = null;

    public bool IsKnownBuiltin(string name) => TryParseBuiltin(name, out _);

    // INVALID is a defined member but names no parameter; it is unknown like any other non-parameter name.
    private static bool TryParseBuiltin(string name, out BuiltInParameter value) =>
        Enum.TryParse(name, out value) && Enum.IsDefined(typeof(BuiltInParameter), value) && value != BuiltInParameter.INVALID;

    public ResolveResult Resolve(JsonObject scope, string documentKey)
    {
        try
        {
            var doc = _findDocument(documentKey);
            if (doc is null) return ResolveResult.Failure("DOCUMENT_CLOSED");
            _documentKey = documentKey;
            switch (scope["kind"]?.GetValue<string>())
            {
                case "SELECTED_ELEMENTS":
                    return ResolveSelected(doc);
                case "ACTIVE_VIEW":
                    return ResolveActiveView(doc, scope);
                case "EXPLICIT_IDS":
                    var refs = new List<string>();
                    if (scope["elementRefs"] is JsonArray arr)
                    {
                        foreach (var n in arr)
                        {
                            var s = n?.GetValue<string>();
                            if (!string.IsNullOrEmpty(s)) refs.Add(s!);
                        }
                    }
                    return ResolveResult.Ok(refs);
                default:
                    return ResolveResult.Failure("SCOPE_UNSUPPORTED");
            }
        }
        catch (Exception)
        {
            return ResolveResult.Failure("RESOLVE_FAILED");
        }
    }

    private ResolveResult ResolveSelected(Document doc)
    {
        var uidoc = _app?.ActiveUIDocument;
        if (uidoc is null || !uidoc.Document.Equals(doc)) return ResolveResult.Failure("DOCUMENT_NOT_ACTIVE");
        var refs = new List<string>();
        foreach (var id in uidoc.Selection.GetElementIds())
        {
            var e = doc.GetElement(id);
            if (e is not null) refs.Add(e.UniqueId);
        }
        return ResolveResult.Ok(refs);
    }

    private ResolveResult ResolveActiveView(Document doc, JsonObject scope)
    {
        var uidoc = _app?.ActiveUIDocument;
        if (uidoc is null || !uidoc.Document.Equals(doc)) return ResolveResult.Failure("DOCUMENT_NOT_ACTIVE");
        var view = uidoc.ActiveView;
        if (scope["viewUniqueId"] is JsonValue v && v.TryGetValue<string>(out var wanted) && wanted != view.UniqueId)
            return ResolveResult.Failure("VIEW_MISMATCH");
        var refs = new List<string>();
        using var collector = new FilteredElementCollector(doc, view.Id);
        foreach (var e in collector.WhereElementIsNotElementType())
        {
            refs.Add(e.UniqueId);
        }
        return ResolveResult.Ok(refs);
    }

    public ReadResult Read(string elementRef, IReadOnlyList<string> fields)
    {
        try
        {
            var key = _documentKey;
            var doc = key is null ? null : _findDocument(key);
            if (doc is null) return ReadResult.ReadFailure("DOCUMENT_CLOSED");
            var element = doc.GetElement(elementRef); // null counts as not found
            if (element is null) return ReadResult.ReadFailure("NOT_FOUND");
            var parameters = new List<ParameterDto>();
            foreach (var field in fields)
            {
                var p = FindParameter(element, field);
                if (p is null) continue; // a missing parameter is omitted
                parameters.Add(ToDto(doc, field, p));
            }
            return ReadResult.Ok(new ElementDto(element.UniqueId, key!, Array.Empty<string>(), parameters));
        }
        catch (Exception)
        {
            return ReadResult.ReadFailure("READ_FAILED");
        }
    }

    private static Parameter? FindParameter(Element element, string field)
    {
        if (field.StartsWith("builtin:", StringComparison.Ordinal))
        {
            return TryParseBuiltin(field.Substring("builtin:".Length), out var bip) ? element.get_Parameter(bip) : null;
        }
        if (field.StartsWith("shared:", StringComparison.Ordinal) && Guid.TryParse(field.Substring("shared:".Length), out var guid))
        {
            return element.get_Parameter(guid);
        }
        return null;
    }

    private static ParameterDto ToDto(Document doc, string identity, Parameter p)
    {
        if (!p.HasValue) return new ParameterDto(identity, null);
        switch (p.StorageType)
        {
            case StorageType.String:
                return new ParameterDto(identity, p.AsString());
            case StorageType.Integer:
                return new ParameterDto(identity, p.AsInteger()); // Yes/No stays a number (decision on #453)
            case StorageType.Double:
                var unit = p.GetUnitTypeId();
                var typeId = unit?.TypeId;
                if (string.IsNullOrEmpty(typeId)) return new ParameterDto(identity, p.AsDouble()); // unitless: no unit
                return new ParameterDto(identity, UnitUtils.ConvertFromInternalUnits(p.AsDouble(), unit), typeId);
            case StorageType.ElementId:
                var id = p.AsElementId();
                if (id is null || id.Equals(ElementId.InvalidElementId)) return new ParameterDto(identity, null);
                return new ParameterDto(identity, doc.GetElement(id)?.UniqueId);
            default:
                return new ParameterDto(identity, null);
        }
    }
}
