using System.Text.Json;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Methods;

/// <summary>adapter.documents (contract addin-channel-documents): the add-in pushes its open-document list.</summary>
public static class AdapterDocumentsMethod
{
    public const string Name = "adapter.documents";
    private const int MaxItems = 64;
    private const int MaxKey = 512;
    private const int MaxName = 255;
    private static readonly string[] Kinds = { "STANDALONE", "CENTRAL", "CLOUD", "SESSION_ONLY" };

    public static void Register(MethodRegistry registry, AdapterSessionRegistry sessions) =>
        registry.Register(Name, (payload, ctx, _) =>
        {
            var docs = Parse(payload);
            if (!sessions.TryReplaceDocuments(ctx.ConnectionId, docs)) throw new InvalidPayloadException();
            return new ValueTask<JsonNode?>(new JsonObject());
        });

    private static List<OpenDocument> Parse(JsonNode? payload)
    {
        if (payload is not JsonObject root || root.Count != 1 || !root.TryGetPropertyValue("documents", out var node) || node is not JsonArray arr)
            throw new InvalidPayloadException();
        if (arr.Count > MaxItems) throw new InvalidPayloadException();
        var list = new List<OpenDocument>(arr.Count);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var active = 0;
        foreach (var item in arr)
        {
            if (item is not JsonObject o || o.Count != (o.ContainsKey("activeView") ? 6 : 5)) throw new InvalidPayloadException();
            var key = Str(o, "documentKey", MaxKey);
            var kind = Str(o, "identityKind", 16);
            var name = Str(o, "displayName", MaxName);
            if (Array.IndexOf(Kinds, kind) < 0) throw new InvalidPayloadException();
            var epoch = Epoch(o);
            if (!o.TryGetPropertyValue("active", out var a) || a is not JsonValue av || !av.TryGetValue<bool>(out var isActive))
                throw new InvalidPayloadException();
            if (isActive && ++active > 1) throw new InvalidPayloadException();
            if (!keys.Add(key)) throw new InvalidPayloadException();
            list.Add(new OpenDocument(key, kind, name, epoch, isActive, ParseView(o)));
        }
        return list;
    }

    private static ActiveView? ParseView(JsonObject o)
    {
        if (!o.TryGetPropertyValue("activeView", out var n)) return null;
        if (n is not JsonObject v || v.Count != 3) throw new InvalidPayloadException();
        var id = ViewStr(v, "uniqueId");
        if (id.Length == 0) throw new InvalidPayloadException();
        return new ActiveView(id, ViewStr(v, "name"), ViewStr(v, "viewType"));
    }

    private static string ViewStr(JsonObject o, string name)
    {
        if (!o.TryGetPropertyValue(name, out var n) || n is not JsonValue v || !v.TryGetValue<string>(out var s)) throw new InvalidPayloadException();
        return s;
    }

    // Length limits count code points, as JSON Schema maxLength does.
    private static string Str(JsonObject o, string name, int max)
    {
        if (!o.TryGetPropertyValue(name, out var n) || n is not JsonValue v || !v.TryGetValue<string>(out var s)) throw new InvalidPayloadException();
        var len = s.EnumerateRunes().Count();
        if (len < 1 || len > max) throw new InvalidPayloadException();
        return s;
    }

    private static long Epoch(JsonObject o)
    {
        if (!o.TryGetPropertyValue("epoch", out var n) || n is not JsonValue v) throw new InvalidPayloadException();
        // Integers only: a JSON number with a fraction or exponent is rejected (1.5; 1.0 is also not an integer token).
        if (v.GetValueKind() != JsonValueKind.Number || !long.TryParse(v.ToJsonString(), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var e))
            throw new InvalidPayloadException();
        return e;
    }
}
