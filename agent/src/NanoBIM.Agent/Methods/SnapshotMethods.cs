using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>local.startSnapshot: validates in a fixed order, queues the read for the session and returns at once. Never logs payload values.</summary>
public static partial class SnapshotMethods
{
    public const string StartName = "local.startSnapshot";
    public const string PageName = "local.getSnapshotPage";
    public const int FirstPageMaxElements = 200;
    public const int FirstPageMaxBytes = 512 * 1024;

    [GeneratedRegex(@"\A(builtin:[A-Z0-9_]+|shared:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\z")]
    private static partial Regex FieldIdentity();

    [GeneratedRegex(@"\A[a-f0-9]{64}\z")]
    private static partial Regex Hash();

    private static readonly string[] AllKinds = { "SELECTED_ELEMENTS", "ACTIVE_VIEW", "EXPLICIT_IDS", "ALL_MODEL", "LEVEL", "SYSTEM" };
    private static readonly string[] ScopeKeys = { "kind", "elementRefs", "viewUniqueId", "includeLinks", "scopeHash", "levelUniqueId", "systemUniqueId" };

    private sealed record Request(
        Guid ProjectId, string Key, Guid BindingId, Guid SessionId, string DocumentKey, long Epoch, string RevitBuild,
        string Kind, string[] ElementRefs, string? ViewUniqueId, bool IncludeLinks, string ScopeHash, string[] Fields,
        bool HasLevelOrSystem, JsonObject Scope, string PayloadHash);

    public static void Register(
        MethodRegistry registry,
        DeviceCredentialStore credentials,
        LocalHandshakeStore handshakes,
        ProjectBindingStore bindings,
        AdapterSessionRegistry sessions,
        AdapterWorkQueue queue,
        AdapterNotifier notifier,
        SnapshotStore snapshots,
        IdempotencyKeyStore keys,
        ISnapshotCursorCodec cursors)
    {
        // One gate makes "idempotency lookup, busy check, create, enqueue" atomic across concurrent starts.
        var gate = new object();
        registry.Register(PageName, (payload, ct) =>
        {
            var req = ParsePage(payload);
            if (!handshakes.TryGet(req.ProjectId, out _)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");
            if (!snapshots.TryGet(req.SnapshotId, out var view) || view.ProjectId != req.ProjectId) throw new ChannelErrorException("NOT_FOUND");
            long offset = 0;
            if (req.Cursor is not null && (!cursors.TryDecode(req.Cursor, out offset, out var cursorSnapshot) || cursorSnapshot != req.SnapshotId))
                throw new ChannelErrorException("CURSOR_INVALID");
            return new ValueTask<JsonNode?>(GetPage(view, offset, sessions, cursors));
        });
        registry.Register(StartName, (payload, ct) =>
        {
            var req = Parse(payload);
            if (!handshakes.TryGet(req.ProjectId, out var stored)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");

            lock (gate)
            {
                // A missing snapshot expires the key's meaning too: run normal checks and replace it on success.
                if (keys.TryGet(req.ProjectId, req.Key, out var known) && snapshots.TryGet(known.ResultId, out var existing))
                {
                    if (!string.Equals(known.PayloadHash, req.PayloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                    // A replay never re-queues or re-notifies.
                    return new ValueTask<JsonNode?>(FirstPage(existing, cursors));
                }

                // shortcut: links, ALL_MODEL, LEVEL and SYSTEM scopes come later.
                if (req.Kind is not ("SELECTED_ELEMENTS" or "ACTIVE_VIEW" or "EXPLICIT_IDS") || req.IncludeLinks)
                    throw new ChannelErrorException("SCOPE_UNSUPPORTED");

                var explicitIds = req.Kind == "EXPLICIT_IDS";
                if (explicitIds ? req.ElementRefs.Length == 0 : req.ElementRefs.Length != 0) throw new InvalidPayloadException();
                if (req.HasLevelOrSystem) throw new InvalidPayloadException();
                if (!string.Equals(req.ScopeHash, ScopeHash.Compute(req.Kind, req.ElementRefs, req.ViewUniqueId, req.IncludeLinks, req.Fields), StringComparison.Ordinal))
                    throw new InvalidPayloadException();

                var contexts = ContextJoin.Current(sessions, bindings, req.ProjectId, stored.ExpectedAdapterBuildHash);
                var same = contexts.Where(c =>
                    c.Binding.BindingId == req.BindingId && c.Session.SessionId == req.SessionId &&
                    string.Equals(c.Document.DocumentKey, req.DocumentKey, StringComparison.Ordinal) &&
                    string.Equals(c.Session.RevitBuild, req.RevitBuild, StringComparison.Ordinal)).ToArray();
                if (same.Length == 0) throw new ChannelErrorException("CONTEXT_MISMATCH");
                var context = same.FirstOrDefault(c => c.Document.Epoch == req.Epoch);
                if (context is null) throw new ChannelErrorException("SNAPSHOT_STALE");
                if (req.Kind != "EXPLICIT_IDS" && !context.Document.Active) throw new ChannelErrorException("CONTEXT_MISMATCH");

                if (!sessions.TryGetConnectionId(req.SessionId, out var connectionId) || queue.IsBusy(connectionId))
                    throw new ChannelErrorException("REVIT_BUSY");

                var snapshotId = Guid.NewGuid();
                var workId = Guid.NewGuid();
                var view = snapshots.Create(snapshotId, req.ProjectId, ContextKey(req), req.ScopeHash, context.Document.Epoch, workId, req.SessionId);
                var item = new AdapterWorkItem(workId, req.DocumentKey, context.Document.Epoch, (JsonObject)req.Scope.DeepClone(), req.Fields);
                if (!queue.TryEnqueue(connectionId, item))
                {
                    snapshots.OnWorkFailed(workId);
                    throw new ChannelErrorException("REVIT_BUSY");
                }
                keys.Put(req.ProjectId, req.Key, new IdempotencyEntry(req.PayloadHash, snapshotId));
                notifier.TryNotify(req.SessionId);
                return new ValueTask<JsonNode?>(FirstPage(view, cursors));
            }
        });
    }

    private static GetPageRequest ParsePage(JsonNode? payload)
    {
        if (payload is not JsonObject root || !root.ContainsKey("path")) throw new InvalidPayloadException();
        foreach (var (name, _) in root) if (name is not ("path" or "query")) throw new InvalidPayloadException();
        var path = Obj(root["path"], "projectId", "snapshotId");
        var projectId = Id(Str(path["projectId"]));
        var snapshotId = Id(Str(path["snapshotId"]));
        string? cursor = null;
        if (root.ContainsKey("query"))
        {
            if (root["query"] is not JsonObject q) throw new InvalidPayloadException();
            foreach (var (name, _) in q) if (name != "cursor") throw new InvalidPayloadException();
            if (q.ContainsKey("cursor")) cursor = Str(q["cursor"]);
        }
        return new GetPageRequest(projectId, snapshotId, cursor);
    }

    private sealed record GetPageRequest(Guid ProjectId, Guid SnapshotId, string? Cursor);

    private static JsonObject GetPage(SnapshotView v, long offset, AdapterSessionRegistry sessions, ISnapshotCursorCodec cursors)
    {
        if (offset > v.Elements.Count) throw new ChannelErrorException("CURSOR_INVALID");
        // Staleness is decided before any element is read.
        var documentKey = DocumentKeyOf(v.Context);
        var current = false;
        foreach (var (_, session, documents) in sessions.Snapshot())
        {
            if (session.SessionId != v.SessionId) continue;
            current = documents.Any(d => string.Equals(d.DocumentKey, documentKey, StringComparison.Ordinal) && d.Epoch == v.EpochStart);
            break;
        }
        if (!current) throw new ChannelErrorException("SNAPSHOT_STALE");

        var elements = new JsonArray();
        long bytes = 0;
        var next = (int)offset;
        while (next < v.Elements.Count)
        {
            var e = v.Elements[next];
            if (elements.Count >= FirstPageMaxElements || (elements.Count > 0 && bytes + e.ByteSize > FirstPageMaxBytes)) break;
            elements.Add(e.Element.DeepClone());
            bytes += e.ByteSize;
            next++;
        }
        var finished = v.State != SnapshotState.Reading;
        var cursor = finished && next == v.Elements.Count ? null : cursors.Encode(next, v.SnapshotId);
        return Page(v, elements, cursor);
    }

    private static string ContextKey(Request r) => $"{r.BindingId:D}|{r.SessionId:D}|{r.Epoch}|{r.DocumentKey}";

    /// <summary>The document key stored as the fourth part of the context key; null when the key has none.</summary>
    private static string? DocumentKeyOf(string context)
    {
        var parts = context.Split('|', 4);
        return parts.Length == 4 ? parts[3] : null;
    }

    /// <summary>The current first page (offset 0) of a snapshot. Replays may find it already finished.</summary>
    private static JsonObject FirstPage(SnapshotView v, ISnapshotCursorCodec cursors)
    {
        var elements = new JsonArray();
        long bytes = 0;
        foreach (var e in v.Elements)
        {
            if (elements.Count >= FirstPageMaxElements || (elements.Count > 0 && bytes + e.ByteSize > FirstPageMaxBytes)) break;
            elements.Add(e.Element.DeepClone());
            bytes += e.ByteSize;
        }
        var finished = v.State != SnapshotState.Reading;
        var cursor = finished && elements.Count == v.Elements.Count ? null : cursors.Encode(elements.Count, v.SnapshotId);
        return Page(v, elements, cursor);
    }

    private static JsonObject Page(SnapshotView v, JsonArray elements, string? cursor)
    {
        var cov = v.Coverage ?? new SnapshotCoverage(0, 0, 0, 0);
        return new JsonObject
        {
            ["snapshotId"] = v.SnapshotId.ToString("D"),
            ["state"] = v.State.ToString().ToUpperInvariant(),
            ["epochStart"] = v.EpochStart,
            ["epochEnd"] = v.EpochEnd,
            ["scopeHash"] = v.ScopeHash,
            ["nextCursor"] = cursor,
            ["elements"] = elements,
            ["coverage"] = new JsonObject { ["expected"] = cov.Expected, ["read"] = cov.Read, ["unsupported"] = cov.Unsupported, ["failed"] = cov.Failed },
        };
    }

    // ---- check 1: strict payload ----

    private static Request Parse(JsonNode? payload)
    {
        var root = Obj(payload, "path", "header", "body");
        var projectId = Id(Str(Obj(root["path"], "projectId")["projectId"]));
        var key = Str(Obj(root["header"], "Idempotency-Key")["Idempotency-Key"]);
        if (!Guid.TryParseExact(key, "D", out _)) throw new InvalidPayloadException();

        var body = Obj(root["body"], "expectedContext", "scope", "fields");
        var ctx = ParseContext(body["expectedContext"]);
        var scope = ParseScope(body["scope"]);

        if (body["fields"] is not JsonArray fieldsNode || fieldsNode.Count < 1 || fieldsNode.Count > 100) throw new InvalidPayloadException();
        var fields = new List<string>(fieldsNode.Count);
        foreach (var n in fieldsNode)
        {
            var s = Str(n);
            if (!FieldIdentity().IsMatch(s)) throw new InvalidPayloadException();
            fields.Add(s);
        }

        var dedupedFields = Snapshots.ScopeHash.DedupSort(fields);
        var canonical = new JsonObject
        {
            ["projectId"] = projectId.ToString("D"),
            ["expectedContext"] = ctx.ToJson(),
            ["scope"] = scope.Canonical.DeepClone(),
            ["fields"] = new JsonArray(dedupedFields.Select(f => (JsonNode?)JsonValue.Create(f)).ToArray()),
        };
        var payloadHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical.ToJsonString()))).ToLowerInvariant();
        // The queued work carries the scope without duplicates; the hash member stays as common.json#/$defs/scope requires.
        return new Request(projectId, key, ctx.BindingId, ctx.SessionId, ctx.DocumentKey, ctx.Epoch, ctx.RevitBuild, scope.Kind, scope.ElementRefs,
            scope.ViewUniqueId, scope.IncludeLinks, scope.ScopeHash, dedupedFields, scope.HasLevelOrSystem, scope.Canonical, payloadHash);
    }

    /// <summary>A parsed common.json#/$defs/context.</summary>
    internal sealed record ParsedContext(Guid BindingId, Guid SessionId, string DocumentKey, long Epoch, string RevitBuild)
    {
        /// <summary>The context in schema member order; part of the idempotency payload hash.</summary>
        public JsonObject ToJson() => new()
        {
            ["bindingId"] = BindingId.ToString("D"), ["sessionId"] = SessionId.ToString("D"),
            ["documentKey"] = DocumentKey, ["epoch"] = Epoch, ["revitBuild"] = RevitBuild,
        };
    }

    /// <summary>A parsed common.json#/$defs/scope. ElementRefs are deduped and sorted; Canonical is the scope in that form, for hashing and queuing.</summary>
    internal sealed record ParsedScope(
        string Kind, string[] ElementRefs, string? ViewUniqueId, bool IncludeLinks, string ScopeHash, bool HasLevelOrSystem, JsonObject Canonical);

    internal static ParsedContext ParseContext(JsonNode? node)
    {
        var ctx = Obj(node, "bindingId", "sessionId", "documentKey", "epoch", "revitBuild");
        var documentKey = Str(ctx["documentKey"]);
        var revitBuild = Str(ctx["revitBuild"]);
        if (documentKey.Length == 0 || revitBuild.Length == 0) throw new InvalidPayloadException();
        var bindingId = Id(Str(ctx["bindingId"]));
        var sessionId = Id(Str(ctx["sessionId"]));
        var epoch = NonNegativeInt(ctx["epoch"]);
        return new ParsedContext(bindingId, sessionId, documentKey, epoch, revitBuild);
    }

    internal static ParsedScope ParseScope(JsonNode? node)
    {
        var scope = node as JsonObject ?? throw new InvalidPayloadException();
        foreach (var (name, _) in scope) if (!ScopeKeys.Contains(name)) throw new InvalidPayloadException();
        foreach (var required in new[] { "kind", "elementRefs", "includeLinks", "scopeHash" }) if (!scope.ContainsKey(required)) throw new InvalidPayloadException();
        var kind = Str(scope["kind"]);
        if (!AllKinds.Contains(kind)) throw new InvalidPayloadException();
        if (scope["elementRefs"] is not JsonArray refsNode || refsNode.Count > 10000) throw new InvalidPayloadException();
        var refs = new List<string>(refsNode.Count);
        foreach (var n in refsNode)
        {
            var s = Str(n);
            if (s.Length == 0) throw new InvalidPayloadException();
            refs.Add(s);
        }
        var includeLinks = Bool(scope["includeLinks"]);
        var scopeHash = Str(scope["scopeHash"]);
        if (!Hash().IsMatch(scopeHash)) throw new InvalidPayloadException();
        string? view = scope.ContainsKey("viewUniqueId") ? Str(scope["viewUniqueId"]) : null;
        var hasLevelOrSystem = false;
        foreach (var name in new[] { "levelUniqueId", "systemUniqueId" })
        {
            if (!scope.ContainsKey(name)) continue;
            Str(scope[name]);
            hasLevelOrSystem = true;
        }

        var dedupedRefs = Snapshots.ScopeHash.DedupSort(refs);
        var canonicalScope = new JsonObject
        {
            ["kind"] = kind,
            ["elementRefs"] = new JsonArray(dedupedRefs.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
            ["includeLinks"] = includeLinks,
            ["scopeHash"] = scopeHash,
        };
        if (view is not null) canonicalScope["viewUniqueId"] = view;
        if (hasLevelOrSystem)
        {
            if (scope.ContainsKey("levelUniqueId")) canonicalScope["levelUniqueId"] = Str(scope["levelUniqueId"]);
            if (scope.ContainsKey("systemUniqueId")) canonicalScope["systemUniqueId"] = Str(scope["systemUniqueId"]);
        }
        return new ParsedScope(kind, dedupedRefs, view, includeLinks, scopeHash, hasLevelOrSystem, canonicalScope);
    }

    internal static JsonObject Obj(JsonNode? node, params string[] keys)
    {
        if (node is not JsonObject o || o.Count != keys.Length) throw new InvalidPayloadException();
        foreach (var k in keys) if (!o.ContainsKey(k)) throw new InvalidPayloadException();
        return o;
    }

    internal static string Str(JsonNode? n)
    {
        try
        {
            return n is JsonValue v && v.TryGetValue<string>(out var s) ? s : throw new InvalidPayloadException();
        }
        catch (InvalidOperationException)
        {
            // JSON can contain a lone surrogate escape that fails only when decoded as a string.
            throw new InvalidPayloadException();
        }
    }

    internal static bool Bool(JsonNode? n) =>
        n is JsonValue v && v.TryGetValue<bool>(out var b) ? b : throw new InvalidPayloadException();

    internal static long NonNegativeInt(JsonNode? n) =>
        n is JsonValue v && v.TryGetValue<long>(out var l) && l >= 0 ? l : throw new InvalidPayloadException();

    internal static Guid Id(string s) =>
        Guid.TryParseExact(s, "D", out var g) && g.ToString("D") == s ? g : throw new InvalidPayloadException();
}
