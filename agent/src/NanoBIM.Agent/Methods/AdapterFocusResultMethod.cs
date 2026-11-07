using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>adapter.focusResult (contract addin-channel-focus-result): the add-in reports a viewpoint.focus. The payload is validated by hand.</summary>
public static class AdapterFocusResultMethod
{
    public const string Name = "adapter.focusResult";
    private const int MaxElementIds = 1000;

    private static readonly string[] FailureCodes =
        { "STALE", "DOCUMENT_CLOSED", "DOCUMENT_NOT_ACTIVE", "TARGET_NOT_FOUND", "VIEW_NOT_OPENABLE", "VIEW_NOT_ACTIVE" };

    private static readonly string[] WarningCodes = { "CAMERA_NOT_RESTORED", "ELEMENTS_NOT_FOUND" };

    public static void Register(MethodRegistry registry, AdapterSessionRegistry sessions, AdapterWorkQueue queue, WorkWaiters waiters) =>
        registry.Register(Name, (payload, ctx, ct) =>
        {
            if (!sessions.TryGetSessionId(ctx.ConnectionId, out _)) throw new InvalidPayloadException();
            if (!TryParse(payload, out var result)) throw new InvalidPayloadException();

            // Work this connection does not hold (unknown, finished, another session, capture/snapshot kind) is rejected.
            // A late result (waiter gone after timeout/cancel, item still queued) is acknowledged and dropped.
            var work = queue.Find(result.WorkId);
            if (work is null) throw new InvalidPayloadException();
            if (work.Value.ConnectionId != ctx.ConnectionId || work.Value.Item is not AdapterFocusWorkItem) throw new InvalidPayloadException();
            var owner = waiters.OwnerOf(result.WorkId);
            if (owner is not null)
            {
                if (owner != ctx.ConnectionId || waiters.KindOf(result.WorkId) != WorkKind.Focus) throw new InvalidPayloadException();
                if (!waiters.TryComplete(result.WorkId, ctx.ConnectionId, result)) throw new InvalidPayloadException();
            }
            queue.Complete(result.WorkId);
            return new ValueTask<JsonNode?>(new JsonObject());
        });

    private static bool TryParse(JsonNode? payload, out FocusResult result)
    {
        result = null!;
        if (payload is not JsonObject o) return false;
        foreach (var (name, _) in o)
            if (name is not ("workId" or "status" or "failureCode" or "documentKey" or "epoch" or "actualViewUniqueId"
                or "selectedUniqueIds" or "warnings" or "missingElementCount")) return false;
        foreach (var req in new[] { "workId", "status", "documentKey", "epoch", "selectedUniqueIds", "warnings", "missingElementCount" })
            if (!o.ContainsKey(req)) return false;

        if (!Str(o["workId"], out var wid) || !Guid.TryParseExact(wid, "D", out var workId)) return false;
        if (!Str(o["status"], out var status) || status is not ("APPLIED" or "FAILED")) return false;
        if (!NonEmpty(o["documentKey"], out var documentKey)) return false;
        if (!Int(o["epoch"], out var epoch) || !Int(o["missingElementCount"], out var missing)) return false;

        if (o["selectedUniqueIds"] is not JsonArray ids || ids.Count > MaxElementIds) return false;
        var selected = new List<string>();
        foreach (var n in ids)
        {
            if (!NonEmpty(n, out var id)) return false;
            selected.Add(id);
        }

        if (o["warnings"] is not JsonArray ws || ws.Count > WarningCodes.Length) return false;
        var warnings = new List<string>();
        foreach (var n in ws)
        {
            if (!Str(n, out var w) || !WarningCodes.Contains(w) || warnings.Contains(w)) return false;
            warnings.Add(w);
        }

        string? failureCode = null, actualView = null;
        if (status == "FAILED")
        {
            if (o.ContainsKey("actualViewUniqueId")) return false;
            if (!o.ContainsKey("failureCode") || !Str(o["failureCode"], out failureCode) || !FailureCodes.Contains(failureCode)) return false;
        }
        else
        {
            if (o.ContainsKey("failureCode")) return false;
            if (!o.ContainsKey("actualViewUniqueId") || !NonEmpty(o["actualViewUniqueId"], out actualView)) return false;
        }

        result = new FocusResult(workId, status == "APPLIED", failureCode, documentKey, epoch, actualView, selected, warnings, missing);
        return true;
    }

    private static bool Int(JsonNode? n, out long value)
    {
        value = 0;
        if (n is not JsonValue v || v.GetValueKind() != System.Text.Json.JsonValueKind.Number) return false;
        if (!v.TryGetValue<long>(out value))
        {
            if (!v.TryGetValue<int>(out var i)) return false;
            value = i;
        }
        return value >= 0;
    }

    private static bool NonEmpty(JsonNode? n, out string value) => Str(n, out value) && value.Length > 0;

    private static bool Str(JsonNode? n, out string value)
    {
        value = "";
        if (n is not JsonValue v || v.GetValueKind() != System.Text.Json.JsonValueKind.String) return false;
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
