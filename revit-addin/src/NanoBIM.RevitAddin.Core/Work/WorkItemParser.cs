using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core.Work;

internal static class WorkItemParser
{
    private const long MaxElements = 10000;
    private const long MaxBytes = 33554432;

    /// <summary>Parses a full takeWork reply frame. Returns false when malformed; work is null for an empty queue.</summary>
    public static bool TryParse(JsonObject reply, out WorkItem? work)
    {
        work = null;
        if (reply["result"] is not JsonObject result || result.Count != 1 || !result.ContainsKey("work"))
        {
            return false;
        }
        var node = result["work"];
        if (node is null)
        {
            return true;
        }
        if (node is not JsonObject w || w.Count != 7)
        {
            return false;
        }
        if (!Str(w, "workId", out var id) || id.Length != 36 || !Guid.TryParseExact(id, "D", out var workId)
            || !Str(w, "kind", out var kind) || kind != "snapshot.read"
            || !Str(w, "documentKey", out var key) || key.Length == 0
            || !Long(w, "epoch", out var epoch) || epoch < 0
            || w["scope"] is not JsonObject scope || !ValidScope(scope)
            || w["fields"] is not JsonArray fieldsNode || fieldsNode.Count < 1 || fieldsNode.Count > 100
            || w["limits"] is not JsonObject limits || limits.Count != 2
            || !Long(limits, "maxElements", out var me) || me != MaxElements
            || !Long(limits, "maxBytes", out var mb) || mb != MaxBytes)
        {
            return false;
        }
        var fields = new List<string>(fieldsNode.Count);
        foreach (var f in fieldsNode)
        {
            if (f is not JsonValue fv || !fv.TryGetValue<string>(out var fs))
            {
                return false;
            }
            fields.Add(fs);
        }
        work = new WorkItem(workId, kind, key, epoch, (JsonObject)scope.DeepClone(), fields, me, mb);
        return true;
    }

    private static readonly HashSet<string> ScopeKinds = new()
    {
        "SELECTED_ELEMENTS", "ACTIVE_VIEW", "EXPLICIT_IDS", "ALL_MODEL", "LEVEL", "SYSTEM",
    };

    private static readonly HashSet<string> ScopeKeys = new()
    {
        "kind", "elementRefs", "viewUniqueId", "includeLinks", "scopeHash", "levelUniqueId", "systemUniqueId",
    };

    /// <summary>Validates common.json#/$defs/scope: required keys, kind enum, member types, no extra keys.</summary>
    private static bool ValidScope(JsonObject s)
    {
        foreach (var kv in s)
        {
            if (!ScopeKeys.Contains(kv.Key)) return false;
        }
        if (!Str(s, "kind", out var kind) || !ScopeKinds.Contains(kind)) return false;
        if (s["elementRefs"] is not JsonArray refs || refs.Count > 10000) return false;
        foreach (var r in refs)
        {
            if (r is not JsonValue rv || !rv.TryGetValue<string>(out var rs) || rs is null || rs.Length == 0) return false;
        }
        if (s["includeLinks"] is not JsonValue il || !il.TryGetValue<bool>(out _)) return false;
        if (!Str(s, "scopeHash", out var hash) || !IsHash(hash)) return false;
        foreach (var opt in new[] { "viewUniqueId", "levelUniqueId", "systemUniqueId" })
        {
            if (s.ContainsKey(opt) && !Str(s, opt, out _)) return false;
        }
        return true;
    }

    private static bool IsHash(string h)
    {
        if (h.Length != 64) return false;
        foreach (var c in h)
        {
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    private static bool Str(JsonObject o, string name, out string value)
    {
        value = string.Empty;
        if (o[name] is JsonValue v && v.TryGetValue<string>(out var s) && s is not null)
        {
            value = s;
            return true;
        }
        return false;
    }

    private static bool Long(JsonObject o, string name, out long value)
    {
        value = 0;
        if (o[name] is not JsonValue v) return false;
        if (v.TryGetValue<long>(out value)) return true;
        // Values built in code (not parsed from the wire) can be int-backed.
        if (v.TryGetValue<int>(out var i))
        {
            value = i;
            return true;
        }
        return false;
    }
}
