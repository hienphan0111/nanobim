using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Work;

/// <summary>A parsed adapter.captureResult payload (addin-channel-capture-result.json).</summary>
public sealed record CaptureResult(
    Guid WorkId, bool Captured, string? FailureCode, string DocumentKey, long EpochStart, long EpochEnd, string ViewUniqueId,
    string? FileName, long? WidthPx, long? HeightPx, JsonObject? Camera, IReadOnlyList<string> ElementUniqueIds);

/// <summary>A parsed adapter.focusResult payload (addin-channel-focus-result.json).</summary>
public sealed record FocusResult(
    Guid WorkId, bool Applied, string? FailureCode, string DocumentKey, long Epoch, string? ActualViewUniqueId,
    IReadOnlyList<string> SelectedUniqueIds, IReadOnlyList<string> Warnings, long MissingElementCount);

/// <summary>The kind of work a waiter belongs to; it decides which add-in result method may complete it.</summary>
public enum WorkKind { Capture, Focus }

public enum WorkOutcomeKind { Completed, TimedOut, AdapterLost, Cancelled }

/// <summary>How an awaited capture ended. Result (capture) or Focus (focus) is set only for <see cref="WorkOutcomeKind.Completed"/>.</summary>
public sealed record WorkOutcome(WorkOutcomeKind Kind, CaptureResult? Result = null, FocusResult? Focus = null);

/// <summary>Maps a capture or focus workId to a pending waiter owned by one add-in connection. Every operation runs under one lock.</summary>
public sealed class WorkWaiters
{
    private sealed record Waiter(string ConnectionId, WorkKind Kind, TaskCompletionSource<WorkOutcome> Tcs);

    private readonly object _gate = new();
    private readonly Dictionary<Guid, Waiter> _waiters = new();
    private readonly HashSet<string> _closed = new(StringComparer.Ordinal);

    public void Register(Guid workId, string connectionId, WorkKind kind = WorkKind.Capture)
    {
        lock (_gate)
        {
            if (_waiters.ContainsKey(workId)) throw new InvalidOperationException("workId already registered");
            var waiter = new Waiter(connectionId, kind, new(TaskCreationOptions.RunContinuationsAsynchronously));
            _waiters[workId] = waiter;
            // Registration can race the pipe's disconnect cleanup; connection ids are never reused.
            if (_closed.Contains(connectionId)) waiter.Tcs.TrySetResult(new WorkOutcome(WorkOutcomeKind.AdapterLost));
        }
    }

    /// <summary>The connection that owns the waiter until its outcome has been consumed.</summary>
    public string? OwnerOf(Guid workId)
    {
        lock (_gate) return _waiters.TryGetValue(workId, out var w) ? w.ConnectionId : null;
    }

    public WorkKind? KindOf(Guid workId)
    {
        lock (_gate) return _waiters.TryGetValue(workId, out var w) ? w.Kind : null;
    }

    /// <summary>Waits for the result. The waiter is removed on every outcome, so a later result is ignored.</summary>
    public async Task<WorkOutcome> Await(Guid workId, TimeSpan timeout, CancellationToken ct)
    {
        Task<WorkOutcome> task;
        lock (_gate)
        {
            if (!_waiters.TryGetValue(workId, out var w)) throw new InvalidOperationException("workId not registered");
            task = w.Tcs.Task;
        }
        try
        {
            return await task.WaitAsync(timeout, ct).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            return new WorkOutcome(WorkOutcomeKind.TimedOut);
        }
        catch (OperationCanceledException)
        {
            return new WorkOutcome(WorkOutcomeKind.Cancelled);
        }
        finally
        {
            lock (_gate) _waiters.Remove(workId);
        }
    }

    /// <summary>Completes a capture waiter. Unknown, finished, foreign-connection or non-capture work is ignored (returns false).</summary>
    public bool TryComplete(Guid workId, string connectionId, CaptureResult result) =>
        TryComplete(workId, connectionId, WorkKind.Capture, new WorkOutcome(WorkOutcomeKind.Completed, result));

    /// <summary>Completes a focus waiter. Unknown, finished, foreign-connection or non-focus work is ignored (returns false).</summary>
    public bool TryComplete(Guid workId, string connectionId, FocusResult result) =>
        TryComplete(workId, connectionId, WorkKind.Focus, new WorkOutcome(WorkOutcomeKind.Completed, Focus: result));

    private bool TryComplete(Guid workId, string connectionId, WorkKind kind, WorkOutcome outcome)
    {
        lock (_gate)
        {
            if (!_waiters.TryGetValue(workId, out var found) || found.ConnectionId != connectionId || found.Kind != kind) return false;
            // Keep the completed task until Await consumes it: a fast add-in may reply before Await starts.
            return found.Tcs.TrySetResult(outcome);
        }
    }

    /// <summary>Connection lost: fails every waiter of it with <see cref="WorkOutcomeKind.AdapterLost"/>.</summary>
    public void FailConnection(string connectionId)
    {
        lock (_gate)
        {
            _closed.Add(connectionId);
            foreach (var w in _waiters.Values)
                if (w.ConnectionId == connectionId) w.Tcs.TrySetResult(new WorkOutcome(WorkOutcomeKind.AdapterLost));
        }
    }
}
