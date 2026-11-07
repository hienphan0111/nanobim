using System.Text.Json;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>adapter.captureResult (contract addin-channel-capture-result): the add-in reports a viewpoint.capture. The payload is validated by hand.</summary>
public static class AdapterCaptureResultMethod
{
    public const string Name = "adapter.captureResult";
    private const int MaxElementIds = 1000;

    private static readonly string[] FailureCodes =
        { "STALE", "DOCUMENT_CLOSED", "DOCUMENT_NOT_ACTIVE", "VIEW_NOT_ACTIVE", "VIEW_NOT_CAPTURABLE", "EXPORT_FAILED", "TOO_LARGE" };

    public static void Register(MethodRegistry registry, AdapterSessionRegistry sessions, AdapterWorkQueue queue, WorkWaiters waiters) =>
        registry.Register(Name, (payload, ctx, ct) =>
        {
            if (!sessions.TryGetSessionId(ctx.ConnectionId, out _)) throw new InvalidPayloadException();
            if (!TryParse(payload, out var result)) throw new InvalidPayloadException();

            // Work held by another connection is never touched. Unknown or timed-out work is a late result: answered and ignored.
            var work = queue.Find(result.WorkId);
            var owner = work?.ConnectionId ?? waiters.OwnerOf(result.WorkId);
            if (owner is not null && owner != ctx.ConnectionId) throw new InvalidPayloadException();
            if (work is not null && work.Value.Item is not AdapterCaptureWorkItem) throw new InvalidPayloadException();
            if (work is null && waiters.KindOf(result.WorkId) is { } kind && kind != WorkKind.Capture) throw new InvalidPayloadException();
            if (owner is not null)
            {
                queue.Complete(result.WorkId);
                waiters.TryComplete(result.WorkId, ctx.ConnectionId, result);
            }
            return new ValueTask<JsonNode?>(new JsonObject());
        });

    private static bool TryParse(JsonNode? payload, out CaptureResult result)
    {
        result = null!;
        if (payload is not JsonObject o) return false;
        foreach (var (name, _) in o)
            if (name is not ("workId" or "status" or "failureCode" or "documentKey" or "epochStart" or "epochEnd" or "viewUniqueId"
                or "fileName" or "widthPx" or "heightPx" or "camera" or "elementUniqueIds")) return false;
        foreach (var req in new[] { "workId", "status", "documentKey", "epochStart", "epochEnd", "viewUniqueId", "elementUniqueIds" })
            if (!o.ContainsKey(req)) return false;

        if (!Str(o["workId"], out var wid) || !Guid.TryParseExact(wid, "D", out var workId)) return false;
        if (!Str(o["status"], out var status) || status is not ("CAPTURED" or "FAILED")) return false;
        if (!NonEmpty(o["documentKey"], out var documentKey) || !NonEmpty(o["viewUniqueId"], out var viewUniqueId)) return false;
        if (!Int(o["epochStart"], 0, out var es) || !Int(o["epochEnd"], 0, out var ee)) return false;
        if (o["elementUniqueIds"] is not JsonArray ids || ids.Count > MaxElementIds) return false;
        var elementIds = new List<string>();
        foreach (var n in ids)
        {
            if (!Str(n, out var id)) return false;
            elementIds.Add(id);
        }

        JsonObject? camera = null;
        if (o.ContainsKey("camera") && o["camera"] is not null)
        {
            if (o["camera"] is not JsonObject c || !ValidCamera(c)) return false;
            camera = c;
        }

        string? failureCode = null, fileName = null;
        long? w = null, h = null;
        if (status == "FAILED")
        {
            if (o.ContainsKey("fileName") || o.ContainsKey("widthPx") || o.ContainsKey("heightPx")) return false;
            if (!o.ContainsKey("failureCode") || !Str(o["failureCode"], out failureCode) || !FailureCodes.Contains(failureCode)) return false;
        }
        else
        {
            if (o.ContainsKey("failureCode")) return false;
            if (!o.ContainsKey("fileName") || !NonEmpty(o["fileName"], out fileName)) return false;
            if (!o.ContainsKey("widthPx") || !Int(o["widthPx"], 1, out var wv)) return false;
            if (!o.ContainsKey("heightPx") || !Int(o["heightPx"], 1, out var hv)) return false;
            w = wv; h = hv;
        }

        result = new CaptureResult(workId, status == "CAPTURED", failureCode, documentKey, es, ee, viewUniqueId, fileName, w, h,
            (JsonObject?)camera?.DeepClone(), elementIds);
        return true;
    }

    private static bool ValidCamera(JsonObject c)
    {
        if (c.Count != 5) return false;
        foreach (var k in new[] { "eye", "forward", "up" })
        {
            if (c[k] is not JsonObject v || v.Count != 3) return false;
            foreach (var axis in new[] { "x", "y", "z" })
                if (v[axis] is not JsonValue n || n.GetValueKind() != JsonValueKind.Number) return false;
        }
        return Str(c["coordinateSystem"], out var cs) && cs == "REVIT_INTERNAL" && Str(c["unit"], out var u) && u == "m";
    }

    private static bool Int(JsonNode? n, long min, out long value)
    {
        value = 0;
        if (n is not JsonValue v || v.GetValueKind() != JsonValueKind.Number) return false;
        if (!v.TryGetValue<long>(out value))
        {
            if (!v.TryGetValue<int>(out var i)) return false;
            value = i;
        }
        return value >= min;
    }

    private static bool NonEmpty(JsonNode? n, out string value) => Str(n, out value) && value.Length > 0;

    private static bool Str(JsonNode? n, out string value)
    {
        value = "";
        if (n is not JsonValue v || v.GetValueKind() != JsonValueKind.String) return false;
        try
        {
            if (!v.TryGetValue<string>(out var s) || s is null) return false;
            value = s;
            return true;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }
}
