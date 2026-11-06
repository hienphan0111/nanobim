using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Work;

/// <summary>A parsed adapter.captureResult payload (addin-channel-capture-result.json).</summary>
public sealed record CaptureResult(
    Guid WorkId, bool Captured, string? FailureCode, string DocumentKey, long EpochStart, long EpochEnd, string ViewUniqueId,
    string? FileName, long? WidthPx, long? HeightPx, JsonObject? Camera, IReadOnlyList<string> ElementUniqueIds);

public enum CaptureOutcomeKind { Completed, TimedOut, AdapterLost, Cancelled }

/// <summary>How an awaited capture ended. Result is set only for <see cref="CaptureOutcomeKind.Completed"/>.</summary>
public sealed record CaptureOutcome(CaptureOutcomeKind Kind, CaptureResult? Result = null);

/// <summary>Maps a capture workId to a pending waiter owned by one add-in connection. Every operation runs under one lock.</summary>
public sealed class CaptureWaiters
{
    private sealed record Waiter(string ConnectionId, TaskCompletionSource<CaptureOutcome> Tcs);

    private readonly object _gate = new();
    private readonly Dictionary<Guid, Waiter> _waiters = new();
    private readonly HashSet<string> _closed = new(StringComparer.Ordinal);

    public void Register(Guid workId, string connectionId)
    {
        lock (_gate)
        {
            if (_waiters.ContainsKey(workId)) throw new InvalidOperationException("workId already registered");
            var waiter = new Waiter(connectionId, new(TaskCreationOptions.RunContinuationsAsynchronously));
            _waiters[workId] = waiter;
            // Registration can race the pipe's disconnect cleanup; connection ids are never reused.
            if (_closed.Contains(connectionId)) waiter.Tcs.TrySetResult(new CaptureOutcome(CaptureOutcomeKind.AdapterLost));
        }
    }

    /// <summary>The connection that owns the waiter until its outcome has been consumed.</summary>
    public string? OwnerOf(Guid workId)
    {
        lock (_gate) return _waiters.TryGetValue(workId, out var w) ? w.ConnectionId : null;
    }

    /// <summary>Waits for the result. The waiter is removed on every outcome, so a later result is ignored.</summary>
    public async Task<CaptureOutcome> Await(Guid workId, TimeSpan timeout, CancellationToken ct)
    {
        Task<CaptureOutcome> task;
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
            return new CaptureOutcome(CaptureOutcomeKind.TimedOut);
        }
        catch (OperationCanceledException)
        {
            return new CaptureOutcome(CaptureOutcomeKind.Cancelled);
        }
        finally
        {
            lock (_gate) _waiters.Remove(workId);
        }
    }

    /// <summary>Completes the waiter. Unknown, finished or foreign-connection work is ignored (returns false).</summary>
    public bool TryComplete(Guid workId, string connectionId, CaptureResult result)
    {
        lock (_gate)
        {
            if (!_waiters.TryGetValue(workId, out var found) || found.ConnectionId != connectionId) return false;
            // Keep the completed task until Await consumes it: a fast add-in may reply before Await starts.
            return found.Tcs.TrySetResult(new CaptureOutcome(CaptureOutcomeKind.Completed, result));
        }
    }

    /// <summary>Connection lost: fails every waiter of it with <see cref="CaptureOutcomeKind.AdapterLost"/>.</summary>
    public void FailConnection(string connectionId)
    {
        lock (_gate)
        {
            _closed.Add(connectionId);
            foreach (var w in _waiters.Values)
                if (w.ConnectionId == connectionId) w.Tcs.TrySetResult(new CaptureOutcome(CaptureOutcomeKind.AdapterLost));
        }
    }
}
