using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>adapter.snapshotChunk (contract addin-channel-snapshot-chunk): the add-in streams a snapshot's elements. The payload is validated by hand.</summary>
public static partial class AdapterSnapshotChunkMethod
{
    public const string Name = "adapter.snapshotChunk";
    private const int MaxChunkElements = 200;

    [GeneratedRegex(@"\A(builtin:[A-Z0-9_]+|shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\z")]
    private static partial Regex ParameterIdentity();

    public static void Register(MethodRegistry registry, AdapterSessionRegistry sessions, AdapterWorkQueue queue, SnapshotStore store) =>
        registry.Register(Name, (payload, ctx, ct) =>
        {
            if (!sessions.TryGetSessionId(ctx.ConnectionId, out var sid)) throw new InvalidPayloadException();
            if (!TryParseWorkId(payload, out var workId)) throw new InvalidPayloadException();

            var parsed = TryParse(payload!.AsObject(), out var seq, out var elements, out var final);
            var outcome = store.ApplyChunk(workId, sid, seq, parsed ? elements : null, parsed ? final : null, w => queue.Complete(w));
            if (outcome == ChunkOutcome.Invalid) throw new InvalidPayloadException();
            return new ValueTask<JsonNode?>(new JsonObject { ["continue"] = outcome == ChunkOutcome.Continue });
        });

    private static bool TryParseWorkId(JsonNode? payload, out Guid workId)
    {
        workId = default;
        return payload is JsonObject o && o.TryGetPropertyValue("workId", out var w)
            && TryString(w, out var s) && Guid.TryParseExact(s, "D", out workId);
    }

    private static bool TryParse(JsonObject o, out long seq, out List<(JsonObject, int)> elements, out SnapshotFinal? final)
    {
        seq = 0; elements = new(); final = null;
        if (o.Count != 4 || !o.ContainsKey("seq") || !o.ContainsKey("elements") || !o.ContainsKey("final")) return false;
        if (!TryInt(o["seq"], out seq)) return false;
        if (o["elements"] is not JsonArray arr || arr.Count > MaxChunkElements) return false;
        foreach (var n in arr)
        {
            if (n is not JsonObject el || !ValidElement(el)) return false;
            elements.Add((el, SnapshotStore.MeasureBytes(el)));
        }
        var f = o["final"];
        if (f is null) return true;
        if (f is not JsonObject fo || fo.Count != 3) return false;
        if (!fo.TryGetPropertyValue("state", out var st) || !TryString(st, out var stateText)) return false;
        SnapshotState state;
        switch (stateText)
        {
            case "COMPLETE": state = SnapshotState.Complete; break;
            case "PARTIAL": state = SnapshotState.Partial; break;
            case "STALE": state = SnapshotState.Stale; break;
            case "FAILED": state = SnapshotState.Failed; break;
            default: return false;
        }
        if (!fo.TryGetPropertyValue("epochEnd", out var ee) || !TryInt(ee, out var epochEnd)) return false;
        if (!fo.TryGetPropertyValue("coverage", out var cv) || cv is not JsonObject co || co.Count != 4) return false;
        if (!co.TryGetPropertyValue("expected", out var a) || !TryInt(a, out var expected)
            || !co.TryGetPropertyValue("read", out var b) || !TryInt(b, out var read)
            || !co.TryGetPropertyValue("unsupported", out var c) || !TryInt(c, out var unsupported)
            || !co.TryGetPropertyValue("failed", out var d) || !TryInt(d, out var failed)) return false;
        final = new SnapshotFinal(state, epochEnd, new SnapshotCoverage(expected, read, unsupported, failed));
        return true;
    }

    private static bool TryInt(JsonNode? n, out long value)
    {
        value = 0;
        if (n is not JsonValue v || v.GetValueKind() != JsonValueKind.Number) return false;
        if (!v.TryGetValue<long>(out value))
        {
            if (!v.TryGetValue<int>(out var i)) return false;
            value = i;
        }
        return value >= 0;
    }

    private static bool TryString(JsonNode? n, [System.Diagnostics.CodeAnalysis.NotNullWhen(true)] out string? value)
    {
        value = null;
        if (n is not JsonValue v) return false;
        try
        {
            return v.TryGetValue<string>(out value) && value is not null;
        }
        catch (InvalidOperationException)
        {
            // A lone surrogate escape can parse as JSON but fail when its string is decoded.
            return false;
        }
    }

    private static bool IsString(JsonNode? n) => TryString(n, out _);

    private static bool ValidElement(JsonObject el)
    {
        if (el.Count != 4 || !IsString(el["uniqueId"]) || !IsString(el["documentKey"])) return false;
        if (el["linkInstancePath"] is not JsonArray path || path.Any(p => !IsString(p))) return false;
        if (el["parameters"] is not JsonArray ps) return false;
        foreach (var p in ps)
        {
            if (p is not JsonObject po || !po.ContainsKey("parameterIdentity") || !po.ContainsKey("value")) return false;
            var allowed = po.ContainsKey("unit") ? 3 : 2;
            if (po.Count != allowed) return false;
            if (!TryString(po["parameterIdentity"], out var ident) || !ParameterIdentity().IsMatch(ident)) return false;
            if (po["value"] is JsonNode val && val is not JsonValue) return false;
            if (po["value"] is JsonValue vv && vv.GetValueKind() is not (JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False)) return false;
            if (po["value"] is JsonValue str && str.GetValueKind() == JsonValueKind.String && !IsString(str)) return false;
            if (po.ContainsKey("unit") && !IsString(po["unit"])) return false;
        }
        return true;
    }
}
