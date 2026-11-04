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
        if (!Str(w, "workId", out var id) || !Guid.TryParse(id, out var workId)
            || !Str(w, "kind", out var kind) || kind != "snapshot.read"
            || !Str(w, "documentKey", out var key) || key.Length == 0
            || !Long(w, "epoch", out var epoch) || epoch < 0
            || w["scope"] is not JsonObject scope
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
