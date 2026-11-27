using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>local.focusViewpoint: validates in order, queues a viewpoint.focus, waits for the add-in's applied ACK and verifies it. Never logs payload values.</summary>
public static class FocusMethods
{
    public const string Name = "local.focusViewpoint";
    public static readonly TimeSpan DefaultDeadline = TimeSpan.FromSeconds(20);

    private sealed record Request(Guid ProjectId, string Key, Guid ViewpointId, SnapshotMethods.ParsedContext Context, JsonObject ExpectedContext, bool HasToken, string PayloadHash);

    public static void Register(
        MethodRegistry registry,
        DeviceCredentialStore credentials,
        LocalHandshakeStore handshakes,
        ProjectBindingStore bindings,
        AdapterSessionRegistry sessions,
        AdapterWorkQueue queue,
        AdapterNotifier notifier,
        CaptureStore captures,
        WorkWaiters waiters,
        FocusResultCache results,
        TimeSpan? deadline = null)
    {
        var pipeline = new FocusPipeline(credentials, handshakes, bindings, sessions, queue, notifier, waiters, results, deadline ?? DefaultDeadline);

        registry.Register(Name, async (payload, ct) =>
        {
            var req = Parse(payload);
            return await pipeline.ExecuteAsync(req.ProjectId, req.Key, req.PayloadHash, req.Context, req.ExpectedContext, () =>
            {
                if (req.HasToken) throw new ChannelErrorException("SCOPE_UNSUPPORTED");

                var found = captures.TryGet(req.ViewpointId);
                if (found is null || found.ProjectId != req.ProjectId) throw new ChannelErrorException("NOT_FOUND");
                var target = found.Viewpoint["target"] as JsonObject ?? throw new ChannelErrorException("NOT_FOUND");
                var storedCtx = target["context"] as JsonObject;
                // A stored target without a usable context can never match: it falls through to CONTEXT_MISMATCH in the pipeline.
                var bindingOk = Guid.TryParseExact(storedCtx?["bindingId"]?.GetValue<string>(), "D", out var bindingId);
                var sessionOk = Guid.TryParseExact(storedCtx?["sessionId"]?.GetValue<string>(), "D", out var sessionId);
                var viewUniqueId = target["viewUniqueId"]?.GetValue<string>() ?? "";
                var elementIds = (target["elementUniqueIds"] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? Array.Empty<string>();
                return new FocusTarget(bindingOk ? bindingId : Guid.Empty, storedCtx?["documentKey"]?.GetValue<string>() ?? "", storedCtx?["epoch"]?.GetValue<long>() ?? -1,
                    sessionOk ? sessionId : Guid.Empty, viewUniqueId, elementIds, target["camera"] is not null);
            }, ct).ConfigureAwait(false);
        });
    }

    private static Request Parse(JsonNode? payload)
    {
        var root = SnapshotMethods.Obj(payload, "path", "header", "body");
        var projectId = SnapshotMethods.Id(SnapshotMethods.Str(SnapshotMethods.Obj(root["path"], "projectId")["projectId"]));
        var key = SnapshotMethods.Str(SnapshotMethods.Obj(root["header"], "Idempotency-Key")["Idempotency-Key"]);
        if (!Guid.TryParseExact(key, "D", out _)) throw new InvalidPayloadException();

        var body = root["body"] as JsonObject ?? throw new InvalidPayloadException();
        foreach (var (name, _) in body)
            if (name is not ("viewpointId" or "expectedContext" or "reconciliationToken")) throw new InvalidPayloadException();
        if (!body.ContainsKey("viewpointId") || !body.ContainsKey("expectedContext")) throw new InvalidPayloadException();
        var viewpointId = SnapshotMethods.Id(SnapshotMethods.Str(body["viewpointId"]));
        var ctx = SnapshotMethods.ParseContext(body["expectedContext"]);
        var hasToken = body.ContainsKey("reconciliationToken");
        string? token = hasToken ? SnapshotMethods.Str(body["reconciliationToken"]) : null;

        var expectedContext = ctx.ToJson();
        var canonical = new JsonObject
        {
            ["projectId"] = projectId.ToString("D"),
            ["viewpointId"] = viewpointId.ToString("D"),
            ["expectedContext"] = expectedContext.DeepClone(),
        };
        if (token is not null) canonical["reconciliationToken"] = token;
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical.ToJsonString()))).ToLowerInvariant();
        return new Request(projectId, key, viewpointId, ctx, expectedContext, hasToken, payloadHash);
    }
}
