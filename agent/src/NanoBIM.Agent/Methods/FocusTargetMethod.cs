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

    private static Request Parse(JsonNode? payload)
    {
        var root = SnapshotMethods.Obj(payload, "projectId", "idempotencyKey", "expectedContext", "target");
        var projectId = SnapshotMethods.Id(SnapshotMethods.Str(root["projectId"]));
        var keyText = SnapshotMethods.Str(root["idempotencyKey"]);
        var key = SnapshotMethods.Id(keyText).ToString("D");
        var ctx = SnapshotMethods.ParseContext(root["expectedContext"]);

        var target = root["target"] as JsonObject ?? throw new InvalidPayloadException();
        foreach (var (name, _) in target)
            if (name is not ("context" or "viewUniqueId" or "sheetUniqueId" or "viewportUniqueId" or "elementUniqueIds" or "camera")) throw new InvalidPayloadException();
        if (!target.ContainsKey("context") || !target.ContainsKey("viewUniqueId") || !target.ContainsKey("elementUniqueIds")) throw new InvalidPayloadException();
        var targetCtx = SnapshotMethods.ParseContext(target["context"]);
        var viewUniqueId = SnapshotMethods.Str(target["viewUniqueId"]);
        if (viewUniqueId.Length == 0) throw new InvalidPayloadException();
        var hasSheet = false;
        foreach (var name in new[] { "sheetUniqueId", "viewportUniqueId" })
            if (target.ContainsKey(name)) { SnapshotMethods.Str(target[name]); hasSheet = true; }
        if (target["elementUniqueIds"] is not JsonArray ids) throw new InvalidPayloadException();
        var elementIds = ids.Select(SnapshotMethods.Str).ToArray();
        if (target.ContainsKey("camera") && target["camera"] is not JsonObject) throw new InvalidPayloadException();

        var expectedContext = ctx.ToJson();
        var canonical = new JsonObject { ["expectedContext"] = expectedContext.DeepClone(), ["target"] = target.DeepClone() };
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical.ToJsonString()))).ToLowerInvariant();
        var focus = new FocusTarget(targetCtx.BindingId, targetCtx.DocumentKey, targetCtx.Epoch, targetCtx.SessionId, viewUniqueId, elementIds, target.ContainsKey("camera"));
        return new Request(projectId, key, ctx, expectedContext, focus, hasSheet, payloadHash);
    }
}
