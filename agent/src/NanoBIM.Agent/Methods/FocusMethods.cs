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

    private sealed record InFlight(string PayloadHash, TaskCompletionSource<JsonNode?> Result);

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
        var wait = deadline ?? DefaultDeadline;
        // One gate makes "idempotency lookup, validation, enqueue" atomic; the wait itself runs outside it.
        var gate = new object();
        var inFlight = new Dictionary<(Guid, string), InFlight>();

        registry.Register(Name, async (payload, ct) =>
        {
            var req = Parse(payload);
            if (!handshakes.TryGet(req.ProjectId, out var stored)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");

            Guid workId = default;
            Task<JsonNode?>? follow = null;
            JsonNode? replay = null;
            TaskCompletionSource<JsonNode?> mine = null!;
            StoredViewpoint viewpoint = null!;
            JsonObject target = null!;
            lock (gate)
            {
                if (inFlight.TryGetValue((req.ProjectId, req.Key), out var running))
                {
                    if (!string.Equals(running.PayloadHash, req.PayloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                    follow = running.Result.Task;
                }
                else if (results.TryGet(req.ProjectId, req.Key, out var knownHash, out var known))
                {
                    if (!string.Equals(knownHash, req.PayloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                    replay = known;
                }
                else
                {
                    if (req.HasToken) throw new ChannelErrorException("SCOPE_UNSUPPORTED");

                    var found = captures.TryGet(req.ViewpointId);
                    if (found is null || found.ProjectId != req.ProjectId) throw new ChannelErrorException("NOT_FOUND");
                    viewpoint = found;
                    target = viewpoint.Viewpoint["target"] as JsonObject ?? throw new ChannelErrorException("NOT_FOUND");
                    var storedCtx = target["context"] as JsonObject;

                    var ctx = req.Context;
                    var contexts = ContextJoin.Current(sessions, bindings, req.ProjectId, stored.ExpectedAdapterBuildHash);
                    var same = contexts.Where(c =>
                        c.Binding.BindingId == ctx.BindingId && c.Session.SessionId == ctx.SessionId &&
                        string.Equals(c.Document.DocumentKey, ctx.DocumentKey, StringComparison.Ordinal) &&
                        string.Equals(c.Session.RevitBuild, ctx.RevitBuild, StringComparison.Ordinal)).ToArray();
                    if (same.Length == 0 || !SameBindingAndDocument(storedCtx, ctx)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                    if (!same.Any(c => c.Document.Epoch == ctx.Epoch)) throw new ChannelErrorException("SNAPSHOT_STALE");

                    if (!sessions.TryGetConnectionId(ctx.SessionId, out var connectionId)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                    var (isActive, _) = sessions.GetActiveView(connectionId, ctx.DocumentKey);
                    if (!isActive) throw new ChannelErrorException("CONTEXT_MISMATCH");
                    if (queue.IsBusy(connectionId)) throw new ChannelErrorException("REVIT_BUSY");

                    var viewUniqueId = target["viewUniqueId"]?.GetValue<string>() ?? "";
                    var elementIds = (target["elementUniqueIds"] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? Array.Empty<string>();
                    workId = Guid.NewGuid();
                    var item = new AdapterFocusWorkItem(workId, ctx.DocumentKey, ctx.Epoch, viewUniqueId, elementIds, target["camera"] is not null);
                    if (!queue.TryEnqueue(connectionId, item)) throw new ChannelErrorException("REVIT_BUSY");
                    waiters.Register(workId, connectionId, WorkKind.Focus);
                    mine = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
                    inFlight[(req.ProjectId, req.Key)] = new InFlight(req.PayloadHash, mine);
                    notifier.TryNotify(ctx.SessionId);
                }
            }
            if (replay is not null) return replay;
            if (follow is not null) return (await follow.WaitAsync(ct).ConfigureAwait(false))?.DeepClone();

            try
            {
                var result = await RunAsync(req, workId, target, waiters, queue, wait, ct).ConfigureAwait(false);
                // Only a success is stored; every failure leaves no entry so a retry runs a new focus.
                results.Put(req.ProjectId, req.Key, req.PayloadHash, result);
                mine.TrySetResult(result.DeepClone());
                return result;
            }
            catch (Exception e)
            {
                mine.TrySetException(e);
                _ = mine.Task.Exception; // observed: followers may never exist
                throw;
            }
            finally
            {
                lock (gate) inFlight.Remove((req.ProjectId, req.Key));
            }
        });
    }

    private static bool SameBindingAndDocument(JsonObject? stored, SnapshotMethods.ParsedContext ctx) =>
        stored is not null &&
        string.Equals(stored["bindingId"]?.GetValue<string>(), ctx.BindingId.ToString("D"), StringComparison.Ordinal) &&
        string.Equals(stored["documentKey"]?.GetValue<string>(), ctx.DocumentKey, StringComparison.Ordinal);

    private static async Task<JsonObject> RunAsync(Request req, Guid workId, JsonObject target, WorkWaiters waiters, AdapterWorkQueue queue, TimeSpan wait, CancellationToken ct)
    {
        try
        {
            var outcome = await waiters.Await(workId, wait, ct).ConfigureAwait(false);
            switch (outcome.Kind)
            {
                case WorkOutcomeKind.TimedOut: throw new ChannelErrorException("DEADLINE_EXCEEDED");
                case WorkOutcomeKind.AdapterLost: throw new ChannelErrorException("CONTEXT_MISMATCH");
                case WorkOutcomeKind.Cancelled: ct.ThrowIfCancellationRequested(); throw new OperationCanceledException();
            }
            var focus = outcome.Focus ?? throw new ChannelErrorException("FOCUS_FAILED");
            if (!focus.Applied)
            {
                throw new ChannelErrorException(focus.FailureCode switch
                {
                    "STALE" => "SNAPSHOT_STALE",
                    "DOCUMENT_CLOSED" or "DOCUMENT_NOT_ACTIVE" => "CONTEXT_MISMATCH",
                    _ => "FOCUS_FAILED",
                });
            }
            var storedView = target["viewUniqueId"]?.GetValue<string>();
            if (!string.Equals(focus.ActualViewUniqueId, storedView, StringComparison.Ordinal) ||
                !string.Equals(focus.DocumentKey, req.Context.DocumentKey, StringComparison.Ordinal))
                throw new ChannelErrorException("FOCUS_FAILED");

            var warnings = new List<string>(focus.Warnings);
            var storedCtx = target["context"] as JsonObject;
            var changed = storedCtx is null ||
                storedCtx["epoch"]?.GetValue<long>() != req.Context.Epoch ||
                !string.Equals(storedCtx["sessionId"]?.GetValue<string>(), req.Context.SessionId.ToString("D"), StringComparison.Ordinal);
            if (changed && !warnings.Contains("MODEL_CHANGED_SINCE_CAPTURE")) warnings.Add("MODEL_CHANGED_SINCE_CAPTURE");

            var actual = req.ExpectedContext.DeepClone().AsObject();
            actual["epoch"] = focus.Epoch;
            return new JsonObject
            {
                ["operationId"] = Guid.NewGuid().ToString("D"),
                ["state"] = "APPLIED",
                ["actualContext"] = actual,
                ["actualViewUniqueId"] = focus.ActualViewUniqueId,
                ["selectedUniqueIds"] = new JsonArray(focus.SelectedUniqueIds.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()),
                ["warnings"] = new JsonArray(warnings.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()),
            };
        }
        finally
        {
            // Whatever happened, the session may take new work and the work is no longer ours.
            queue.Complete(workId);
        }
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
