using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>A focus target resolved by a method (stored capture or request payload): where it was captured and what to focus.</summary>
internal sealed record FocusTarget(Guid BindingId, string DocumentKey, long Epoch, Guid SessionId, string ViewUniqueId, string[] ElementUniqueIds, bool HasCamera);

/// <summary>The focus pipeline shared by local.focusViewpoint and agent.focusTarget: idempotency, context checks, enqueue, wait, ACK check, warnings. Never logs payload values.</summary>
internal sealed class FocusPipeline
{
    private sealed record InFlight(string PayloadHash, TaskCompletionSource<JsonNode?> Result);

    private readonly DeviceCredentialStore _credentials;
    private readonly LocalHandshakeStore _handshakes;
    private readonly ProjectBindingStore _bindings;
    private readonly AdapterSessionRegistry _sessions;
    private readonly AdapterWorkQueue _queue;
    private readonly AdapterNotifier _notifier;
    private readonly WorkWaiters _waiters;
    private readonly FocusResultCache _results;
    private readonly TimeSpan _wait;
    // One gate makes "idempotency lookup, validation, enqueue" atomic; the wait itself runs outside it.
    private readonly object _gate = new();
    private readonly Dictionary<(Guid, string), InFlight> _inFlight = new();

    public FocusPipeline(DeviceCredentialStore credentials, LocalHandshakeStore handshakes, ProjectBindingStore bindings, AdapterSessionRegistry sessions,
        AdapterWorkQueue queue, AdapterNotifier notifier, WorkWaiters waiters, FocusResultCache results, TimeSpan wait)
    {
        _credentials = credentials; _handshakes = handshakes; _bindings = bindings; _sessions = sessions;
        _queue = queue; _notifier = notifier; _waiters = waiters; _results = results; _wait = wait;
    }

    /// <summary>Runs the pipeline. <paramref name="resolve"/> runs under the gate after the idempotency lookup, and throws the method's own errors (SCOPE_UNSUPPORTED, NOT_FOUND).</summary>
    public async Task<JsonNode?> ExecuteAsync(Guid projectId, string key, string payloadHash, SnapshotMethods.ParsedContext ctx, JsonObject expectedContext, Func<FocusTarget> resolve, CancellationToken ct)
    {
        if (!_handshakes.TryGet(projectId, out var stored)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
        if (!_credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");

        Guid workId = default;
        Task<JsonNode?>? follow = null;
        JsonNode? replay = null;
        TaskCompletionSource<JsonNode?> mine = null!;
        FocusTarget target = null!;
        lock (_gate)
        {
            if (_inFlight.TryGetValue((projectId, key), out var running))
            {
                if (!string.Equals(running.PayloadHash, payloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                follow = running.Result.Task;
            }
            else if (_results.TryGet(projectId, key, out var knownHash, out var known))
            {
                if (!string.Equals(knownHash, payloadHash, StringComparison.Ordinal)) throw new ChannelErrorException("IDEMPOTENCY_CONFLICT");
                replay = known;
            }
            else
            {
                target = resolve();

                var contexts = ContextJoin.Current(_sessions, _bindings, projectId, stored.ExpectedAdapterBuildHash);
                var same = contexts.Where(c =>
                    c.Binding.BindingId == ctx.BindingId && c.Session.SessionId == ctx.SessionId &&
                    string.Equals(c.Document.DocumentKey, ctx.DocumentKey, StringComparison.Ordinal) &&
                    string.Equals(c.Session.RevitBuild, ctx.RevitBuild, StringComparison.Ordinal)).ToArray();
                if (same.Length == 0 || target.BindingId != ctx.BindingId || !string.Equals(target.DocumentKey, ctx.DocumentKey, StringComparison.Ordinal)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                if (!same.Any(c => c.Document.Epoch == ctx.Epoch)) throw new ChannelErrorException("SNAPSHOT_STALE");

                if (!_sessions.TryGetConnectionId(ctx.SessionId, out var connectionId)) throw new ChannelErrorException("CONTEXT_MISMATCH");
                var (isActive, _) = _sessions.GetActiveView(connectionId, ctx.DocumentKey);
                if (!isActive) throw new ChannelErrorException("CONTEXT_MISMATCH");
                if (_queue.IsBusy(connectionId)) throw new ChannelErrorException("REVIT_BUSY");

                workId = Guid.NewGuid();
                var item = new AdapterFocusWorkItem(workId, ctx.DocumentKey, ctx.Epoch, target.ViewUniqueId, target.ElementUniqueIds, target.HasCamera);
                if (!_queue.TryEnqueue(connectionId, item)) throw new ChannelErrorException("REVIT_BUSY");
                _waiters.Register(workId, connectionId, WorkKind.Focus);
                mine = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
                _inFlight[(projectId, key)] = new InFlight(payloadHash, mine);
                _notifier.TryNotify(ctx.SessionId);
            }
        }
        if (replay is not null) return replay;
        if (follow is not null) return (await follow.WaitAsync(ct).ConfigureAwait(false))?.DeepClone();

        try
        {
            var result = await RunAsync(ctx, expectedContext, workId, target, ct).ConfigureAwait(false);
            // Only a success is stored; every failure leaves no entry so a retry runs a new focus.
            _results.Put(projectId, key, payloadHash, result);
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
            lock (_gate) _inFlight.Remove((projectId, key));
        }
    }

    private async Task<JsonObject> RunAsync(SnapshotMethods.ParsedContext ctx, JsonObject expectedContext, Guid workId, FocusTarget target, CancellationToken ct)
    {
        try
        {
            var outcome = await _waiters.Await(workId, _wait, ct).ConfigureAwait(false);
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
            if (!string.Equals(focus.ActualViewUniqueId, target.ViewUniqueId, StringComparison.Ordinal) ||
                !string.Equals(focus.DocumentKey, ctx.DocumentKey, StringComparison.Ordinal))
                throw new ChannelErrorException("FOCUS_FAILED");

            var warnings = new List<string>(focus.Warnings);
            var changed = target.Epoch != ctx.Epoch || target.SessionId != ctx.SessionId;
            if (changed && !warnings.Contains("MODEL_CHANGED_SINCE_CAPTURE")) warnings.Add("MODEL_CHANGED_SINCE_CAPTURE");

            var actual = expectedContext.DeepClone().AsObject();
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
            _queue.Complete(workId);
        }
    }
}
