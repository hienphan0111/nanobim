using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>local.captureViewpoint: validates in the order of startSnapshot, queues a capture, waits for the add-in, verifies the PNG and stores the viewpoint. Never logs payload values.</summary>
public static partial class CaptureMethods
{
    public const string Name = "local.captureViewpoint";
    public static readonly TimeSpan DefaultDeadline = TimeSpan.FromSeconds(20);
    public const int MaxExplicitRefs = 1000;
    public const long MaxImageBytes = 8388608;

    private static readonly byte[] PngSignature = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
    private static readonly string[] AllKinds = { "SELECTED_ELEMENTS", "ACTIVE_VIEW", "EXPLICIT_IDS", "ALL_MODEL", "LEVEL", "SYSTEM" };
    private static readonly string[] ScopeKeys = { "kind", "elementRefs", "viewUniqueId", "includeLinks", "scopeHash", "levelUniqueId", "systemUniqueId" };

    [GeneratedRegex(@"\A[a-f0-9]{64}\z")]
    private static partial Regex Hash();

    private sealed record Request(
        Guid ProjectId, string Key, Guid BindingId, Guid SessionId, string DocumentKey, long Epoch, string RevitBuild, JsonObject ExpectedContext,
        string ViewUniqueId, string Kind, string[] ElementRefs, string? ScopeViewUniqueId, bool IncludeLinks, string ScopeHash, bool HasLevelOrSystem, string PayloadHash);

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
        CaptureWaiters waiters,
        IdempotencyKeyStore keys,
        TimeProvider time,
        TimeSpan? deadline = null)
    {
        var wait = deadline ?? DefaultDeadline;
        // One gate makes "idempotency lookup, busy check, enqueue" atomic; the wait itself runs outside it.
        var gate = new object();
        var inFlight = new Dictionary<(Guid, string), InFlight>();

        registry.Register(Name, async (payload, ct) =>
        {
            var req = Parse(payload);
            if (!handshakes.TryGet(req.ProjectId, out var stored)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");

            Guid workId = default;
            string workDir = "";
            Task<JsonNode?>? follow = null;
            JsonNode? replay = null;
            TaskCompletionSource<JsonNode?> mine = null!;
            lock (gate)
            {
                if (inFlight.TryGetValue((req.ProjectId, req.Key), out var running))
                {
                    if (!string.Equals(running.PayloadHash, req.PayloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                    // A second call under the same key shares the one running capture.
                    follow = running.Result.Task;
                }
                else if (keys.TryGet(req.ProjectId, req.Key, out var known))
                {
                    if (!string.Equals(known.PayloadHash, req.PayloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                    var existing = captures.TryGet(known.ResultId);
                    if (existing is null) throw new ChannelErrorException("NOT_FOUND");
                    replay = existing.Viewpoint;
                }
                else
                {
                // shortcut: links, ALL_MODEL, LEVEL and SYSTEM scopes are not captured.
                if (req.Kind is not ("SELECTED_ELEMENTS" or "ACTIVE_VIEW" or "EXPLICIT_IDS") || req.IncludeLinks)
                    throw new ChannelErrorException("SCOPE_UNSUPPORTED");

                var explicitIds = req.Kind == "EXPLICIT_IDS";
                if (explicitIds ? req.ElementRefs.Length is < 1 or > MaxExplicitRefs : req.ElementRefs.Length != 0) throw new InvalidPayloadException();
                if (req.HasLevelOrSystem) throw new InvalidPayloadException();
                if (!string.Equals(req.ScopeHash, Snapshots.ScopeHash.Compute(req.Kind, req.ElementRefs, req.ScopeViewUniqueId, req.IncludeLinks, Array.Empty<string>()), StringComparison.Ordinal))
                    throw new InvalidPayloadException();

                var contexts = ContextJoin.Current(sessions, bindings, req.ProjectId, stored.ExpectedAdapterBuildHash);
                var same = contexts.Where(c =>
                    c.Binding.BindingId == req.BindingId && c.Session.SessionId == req.SessionId &&
                    string.Equals(c.Document.DocumentKey, req.DocumentKey, StringComparison.Ordinal) &&
                    string.Equals(c.Session.RevitBuild, req.RevitBuild, StringComparison.Ordinal)).ToArray();
                if (same.Length == 0) throw new ChannelErrorException("CONTEXT_MISMATCH");
                if (!same.Any(c => c.Document.Epoch == req.Epoch)) throw new ChannelErrorException("SNAPSHOT_STALE");

                if (!sessions.TryGetConnectionId(req.SessionId, out var connectionId)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                var (isActive, activeView) = sessions.GetActiveView(connectionId, req.DocumentKey);
                if (!isActive || !string.Equals(activeView, req.ViewUniqueId, StringComparison.Ordinal)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                if (queue.IsBusy(connectionId)) throw new ChannelErrorException("REVIT_BUSY");

                workId = Guid.NewGuid();
                workDir = captures.CreateWorkDirectory(workId);
                IReadOnlyList<string>? refs = req.Kind switch { "SELECTED_ELEMENTS" => null, "EXPLICIT_IDS" => req.ElementRefs, _ => Array.Empty<string>() };
                var item = new AdapterCaptureWorkItem(workId, req.DocumentKey, req.Epoch, req.ViewUniqueId, refs, workDir);
                if (!queue.TryEnqueue(connectionId, item))
                {
                    captures.DeleteWorkDirectory(workId);
                    throw new ChannelErrorException("REVIT_BUSY");
                }
                waiters.Register(workId, connectionId);
                mine = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
                inFlight[(req.ProjectId, req.Key)] = new InFlight(req.PayloadHash, mine);
                notifier.TryNotify(req.SessionId);
                }
            }
            if (replay is not null) return replay;
            if (follow is not null) return (await follow.WaitAsync(ct).ConfigureAwait(false))?.DeepClone();

            try
            {
                var viewpoint = await RunAsync(req, workId, workDir, waiters, queue, captures, time, wait, ct).ConfigureAwait(false);
                // The key becomes known only once the viewpoint is stored.
                keys.Put(req.ProjectId, req.Key, new IdempotencyEntry(req.PayloadHash, Guid.Parse(viewpoint["id"]!.GetValue<string>())));
                mine.TrySetResult(viewpoint.DeepClone());
                return viewpoint;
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

    private static async Task<JsonObject> RunAsync(
        Request req, Guid workId, string workDir, CaptureWaiters waiters, AdapterWorkQueue queue, CaptureStore captures, TimeProvider time, TimeSpan wait, CancellationToken ct)
    {
        var done = false;
        try
        {
            var outcome = await waiters.Await(workId, wait, ct).ConfigureAwait(false);
            // Whatever happened, the session may take new work and the work is no longer ours.
            queue.Complete(workId);
            switch (outcome.Kind)
            {
                case CaptureOutcomeKind.TimedOut: throw new ChannelErrorException("DEADLINE_EXCEEDED");
                case CaptureOutcomeKind.AdapterLost: throw new ChannelErrorException("CONTEXT_MISMATCH");
                case CaptureOutcomeKind.Cancelled: ct.ThrowIfCancellationRequested(); throw new OperationCanceledException();
            }
            var result = outcome.Result!;
            if (!result.Captured)
            {
                throw new ChannelErrorException(result.FailureCode switch
                {
                    "STALE" => "SNAPSHOT_STALE",
                    "DOCUMENT_CLOSED" or "DOCUMENT_NOT_ACTIVE" or "VIEW_NOT_ACTIVE" => "CONTEXT_MISMATCH",
                    _ => "CAPTURE_FAILED",
                });
            }
            if (!string.Equals(result.DocumentKey, req.DocumentKey, StringComparison.Ordinal) ||
                !string.Equals(result.ViewUniqueId, req.ViewUniqueId, StringComparison.Ordinal) ||
                result.EpochStart != req.Epoch || result.EpochEnd != req.Epoch)
                throw new ChannelErrorException("SNAPSHOT_STALE");

            var (path, sha, length) = VerifyImage(workDir, result.FileName!);
            var id = Guid.NewGuid();
            var target = new JsonObject
            {
                ["context"] = req.ExpectedContext.DeepClone(),
                ["viewUniqueId"] = req.ViewUniqueId,
                ["elementUniqueIds"] = new JsonArray(result.ElementUniqueIds.Select(e => (JsonNode?)JsonValue.Create(e)).ToArray()),
            };
            if (result.Camera is not null) target["camera"] = result.Camera.DeepClone();
            var viewpoint = new JsonObject
            {
                ["id"] = id.ToString("D"),
                ["imageRevisionId"] = Guid.NewGuid().ToString("D"),
                ["imageSha256"] = sha,
                ["capturedAt"] = time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
                ["sourceKind"] = "REVIT_CAPTURE",
                ["target"] = target,
            };
            captures.Add(new StoredViewpoint(id, workId, (JsonObject)viewpoint.DeepClone(), path, sha, length));
            done = true;
            return viewpoint;
        }
        finally
        {
            if (!done) captures.DeleteWorkDirectory(workId);
            queue.Complete(workId);
        }
    }

    /// <summary>The file named by the add-in, only if it is a bare name directly inside the work directory, a PNG of 1..8 MiB.</summary>
    private static (string Path, string Sha256, long Length) VerifyImage(string workDir, string fileName)
    {
        if (fileName.Length == 0 || fileName.Contains('/') || fileName.Contains('\\') || fileName.Contains(':') || fileName.Contains("..", StringComparison.Ordinal) ||
            fileName.Contains('\0') || Path.IsPathRooted(fileName))
            throw new ChannelErrorException("CAPTURE_FAILED");
        try
        {
            var dir = Path.GetFullPath(workDir);
            var path = Path.GetFullPath(Path.Combine(dir, fileName));
            if (!string.Equals(Path.GetDirectoryName(path), dir.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase) || !File.Exists(path))
                throw new ChannelErrorException("CAPTURE_FAILED");
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length < 1 || stream.Length > MaxImageBytes) throw new ChannelErrorException("CAPTURE_FAILED");
            var head = new byte[PngSignature.Length];
            if (stream.Read(head, 0, head.Length) != head.Length || !head.AsSpan().SequenceEqual(PngSignature)) throw new ChannelErrorException("CAPTURE_FAILED");
            stream.Position = 0;
            var sha = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            return (path, sha, stream.Length);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            throw new ChannelErrorException("CAPTURE_FAILED");
        }
    }

    private static Request Parse(JsonNode? payload)
    {
        var root = SnapshotMethods.Obj(payload, "path", "header", "body");
        var projectId = SnapshotMethods.Id(SnapshotMethods.Str(SnapshotMethods.Obj(root["path"], "projectId")["projectId"]));
        var key = SnapshotMethods.Str(SnapshotMethods.Obj(root["header"], "Idempotency-Key")["Idempotency-Key"]);
        if (!Guid.TryParseExact(key, "D", out _)) throw new InvalidPayloadException();

        var body = SnapshotMethods.Obj(root["body"], "expectedContext", "viewUniqueId", "scope");
        var ctx = SnapshotMethods.Obj(body["expectedContext"], "bindingId", "sessionId", "documentKey", "epoch", "revitBuild");
        var documentKey = SnapshotMethods.Str(ctx["documentKey"]);
        var revitBuild = SnapshotMethods.Str(ctx["revitBuild"]);
        if (documentKey.Length == 0 || revitBuild.Length == 0) throw new InvalidPayloadException();
        var bindingId = SnapshotMethods.Id(SnapshotMethods.Str(ctx["bindingId"]));
        var sessionId = SnapshotMethods.Id(SnapshotMethods.Str(ctx["sessionId"]));
        var epoch = SnapshotMethods.NonNegativeInt(ctx["epoch"]);
        var viewUniqueId = SnapshotMethods.Str(body["viewUniqueId"]);
        if (viewUniqueId.Length == 0) throw new InvalidPayloadException();

        var scope = body["scope"] as JsonObject ?? throw new InvalidPayloadException();
        foreach (var (name, _) in scope) if (!ScopeKeys.Contains(name)) throw new InvalidPayloadException();
        foreach (var required in new[] { "kind", "elementRefs", "includeLinks", "scopeHash" }) if (!scope.ContainsKey(required)) throw new InvalidPayloadException();
        var kind = SnapshotMethods.Str(scope["kind"]);
        if (!AllKinds.Contains(kind)) throw new InvalidPayloadException();
        if (scope["elementRefs"] is not JsonArray refsNode || refsNode.Count > 10000) throw new InvalidPayloadException();
        var refs = new List<string>(refsNode.Count);
        foreach (var n in refsNode)
        {
            var s = SnapshotMethods.Str(n);
            if (s.Length == 0) throw new InvalidPayloadException();
            refs.Add(s);
        }
        var includeLinks = SnapshotMethods.Bool(scope["includeLinks"]);
        var scopeHash = SnapshotMethods.Str(scope["scopeHash"]);
        if (!Hash().IsMatch(scopeHash)) throw new InvalidPayloadException();
        var scopeView = scope.ContainsKey("viewUniqueId") ? SnapshotMethods.Str(scope["viewUniqueId"]) : null;
        var hasLevelOrSystem = false;
        foreach (var name in new[] { "levelUniqueId", "systemUniqueId" })
        {
            if (!scope.ContainsKey(name)) continue;
            SnapshotMethods.Str(scope[name]);
            hasLevelOrSystem = true;
        }

        var deduped = Snapshots.ScopeHash.DedupSort(refs);
        var canonicalScope = new JsonObject
        {
            ["kind"] = kind,
            ["elementRefs"] = new JsonArray(deduped.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
            ["includeLinks"] = includeLinks,
            ["scopeHash"] = scopeHash,
        };
        if (scopeView is not null) canonicalScope["viewUniqueId"] = scopeView;
        foreach (var name in new[] { "levelUniqueId", "systemUniqueId" })
            if (scope.ContainsKey(name)) canonicalScope[name] = SnapshotMethods.Str(scope[name]);
        var expectedContext = new JsonObject
        {
            ["bindingId"] = bindingId.ToString("D"), ["sessionId"] = sessionId.ToString("D"),
            ["documentKey"] = documentKey, ["epoch"] = epoch, ["revitBuild"] = revitBuild,
        };
        var canonical = new JsonObject
        {
            ["projectId"] = projectId.ToString("D"),
            ["expectedContext"] = expectedContext.DeepClone(),
            ["viewUniqueId"] = viewUniqueId,
            ["scope"] = canonicalScope,
        };
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical.ToJsonString()))).ToLowerInvariant();
        return new Request(projectId, key, bindingId, sessionId, documentKey, epoch, revitBuild, expectedContext, viewUniqueId, kind, deduped,
            scopeView, includeLinks, scopeHash, hasLevelOrSystem, payloadHash);
    }
}
