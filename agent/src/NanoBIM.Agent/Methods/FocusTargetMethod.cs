using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>agent.focusTarget: pipe-only twin of local.focusViewpoint whose target comes from the payload (a server viewpoint) instead of the CaptureStore. Shares <see cref="FocusPipeline"/>. Never logs payload values.</summary>
public static class FocusTargetMethod
{
    public const string Name = "agent.focusTarget";

    private sealed record Request(Guid ProjectId, string Key, SnapshotMethods.ParsedContext Context, JsonObject ExpectedContext, FocusTarget Target, bool HasSheetScope, string PayloadHash);

    public static void Register(
        MethodRegistry registry,
        DeviceCredentialStore credentials,
        LocalHandshakeStore handshakes,
        ProjectBindingStore bindings,
        AdapterSessionRegistry sessions,
        AdapterWorkQueue queue,
        AdapterNotifier notifier,
        WorkWaiters waiters,
        FocusResultCache results,
        TimeSpan? deadline = null)
    {
        var pipeline = new FocusPipeline(credentials, handshakes, bindings, sessions, queue, notifier, waiters, results, deadline ?? FocusMethods.DefaultDeadline);

        registry.Register(Name, async (payload, ct) =>
        {
            var req = Parse(payload);
            return await pipeline.ExecuteAsync(req.ProjectId, req.Key, req.PayloadHash, req.Context, req.ExpectedContext, () =>
            {
                if (req.HasSheetScope) throw new ChannelErrorException("SCOPE_UNSUPPORTED");
                return req.Target;
            }, ct).ConfigureAwait(false);
        });
    }

    private sealed record Vec(double X, double Y, double Z)
    {
        public JsonObject ToJson() => new() { ["x"] = X, ["y"] = Y, ["z"] = Z };
    }

    private sealed record Camera(Vec Eye, Vec Forward, Vec Up)
    {
        // coordinateSystem and unit are single-value enums, so the canonical form is fixed.
        public JsonObject ToJson() => new()
        {
            ["eye"] = Eye.ToJson(), ["forward"] = Forward.ToJson(), ["up"] = Up.ToJson(),
            ["coordinateSystem"] = "REVIT_INTERNAL", ["unit"] = "m",
        };
    }

    private static Vec ParseVec(JsonNode? node)
    {
        var o = SnapshotMethods.Obj(node, "x", "y", "z");
        return new Vec(Num(o["x"]), Num(o["y"]), Num(o["z"]));
    }

    private static double Num(JsonNode? n)
    {
        if (n is JsonValue v)
        {
            if (v.TryGetValue<double>(out var d) && double.IsFinite(d)) return d;
            if (v.TryGetValue<long>(out var l)) return l; // a node built in code may hold an integer
            if (v.TryGetValue<int>(out var i)) return i;
        }
        throw new InvalidPayloadException();
    }

    private static Camera ParseCamera(JsonNode? node)
    {
        var o = SnapshotMethods.Obj(node, "eye", "forward", "up", "coordinateSystem", "unit");
        if (SnapshotMethods.Str(o["coordinateSystem"]) != "REVIT_INTERNAL" || SnapshotMethods.Str(o["unit"]) != "m") throw new InvalidPayloadException();
        return new Camera(ParseVec(o["eye"]), ParseVec(o["forward"]), ParseVec(o["up"]));
    }

    private static Request Parse(JsonNode? payload)
    {
        var root = SnapshotMethods.Obj(payload, "projectId", "idempotencyKey", "expectedContext", "target");
        var projectId = SnapshotMethods.Id(SnapshotMethods.Str(root["projectId"]));
        var key = SnapshotMethods.Id(SnapshotMethods.Str(root["idempotencyKey"])).ToString("D");
        var ctx = SnapshotMethods.ParseContext(root["expectedContext"]);

        var target = root["target"] as JsonObject ?? throw new InvalidPayloadException();
        foreach (var (name, _) in target)
            if (name is not ("context" or "viewUniqueId" or "sheetUniqueId" or "viewportUniqueId" or "elementUniqueIds" or "camera")) throw new InvalidPayloadException();
        if (!target.ContainsKey("context") || !target.ContainsKey("viewUniqueId") || !target.ContainsKey("elementUniqueIds")) throw new InvalidPayloadException();
        var targetCtx = SnapshotMethods.ParseContext(target["context"]);
        var viewUniqueId = SnapshotMethods.Str(target["viewUniqueId"]);
        if (viewUniqueId.Length == 0) throw new InvalidPayloadException();
        string? sheet = target.ContainsKey("sheetUniqueId") ? SnapshotMethods.Str(target["sheetUniqueId"]) : null;
        string? viewport = target.ContainsKey("viewportUniqueId") ? SnapshotMethods.Str(target["viewportUniqueId"]) : null;
        if (target["elementUniqueIds"] is not JsonArray ids) throw new InvalidPayloadException();
        var elementIds = ids.Select(SnapshotMethods.Str).ToArray();
        var camera = target.ContainsKey("camera") ? ParseCamera(target["camera"]) : null;

        // Canonical JSON rebuilt from the parsed values in a fixed key order: property order in the request never changes the hash.
        var expectedContext = ctx.ToJson();
        var canonicalTarget = new JsonObject { ["context"] = targetCtx.ToJson(), ["viewUniqueId"] = viewUniqueId };
        if (sheet is not null) canonicalTarget["sheetUniqueId"] = sheet;
        if (viewport is not null) canonicalTarget["viewportUniqueId"] = viewport;
        canonicalTarget["elementUniqueIds"] = new JsonArray(elementIds.Select(e => (JsonNode?)JsonValue.Create(e)).ToArray());
        if (camera is not null) canonicalTarget["camera"] = camera.ToJson();
        var canonical = new JsonObject
        {
            ["projectId"] = projectId.ToString("D"),
            ["expectedContext"] = expectedContext.DeepClone(),
            ["target"] = canonicalTarget,
        };
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical.ToJsonString()))).ToLowerInvariant();
        var focus = new FocusTarget(targetCtx.BindingId, targetCtx.DocumentKey, targetCtx.Epoch, targetCtx.SessionId, viewUniqueId, elementIds, camera is not null);
        return new Request(projectId, key, ctx, expectedContext, focus, sheet is not null || viewport is not null, payloadHash);
    }
}
