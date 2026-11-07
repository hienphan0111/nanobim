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

/// <summary>The lifecycle of a registered workId.</summary>
public enum WorkState { Pending, Completed, Expired }

/// <summary>What <see cref="WorkWaiters.TryAccept"/> decided about an add-in result.</summary>
public enum AcceptResult { Accepted, Duplicate, Late, Unknown }

public enum WorkOutcomeKind { Completed, TimedOut, AdapterLost, Cancelled }

/// <summary>How an awaited capture ended. Result (capture) or Focus (focus) is set only for <see cref="WorkOutcomeKind.Completed"/>.</summary>
public sealed record WorkOutcome(WorkOutcomeKind Kind, CaptureResult? Result = null, FocusResult? Focus = null);

/// <summary>
/// Maps a capture or focus workId to a record owned by one add-in connection. Every operation runs under one lock.
/// Terminal records (Completed/Expired) are kept for <see cref="TerminalTtl"/> and at most <see cref="MaxTerminalRecords"/>,
/// so a duplicate or late result can be told from an unknown one. A pending record is never pruned.
/// </summary>
public sealed class WorkWaiters
{
    public static readonly TimeSpan TerminalTtl = TimeSpan.FromMinutes(10);
    public const int MaxTerminalRecords = 256;

    private sealed class Record
    {
        public required string ConnectionId { get; init; }
        public required WorkKind Kind { get; init; }
        public required TaskCompletionSource<WorkOutcome> Tcs { get; init; }
        public WorkState State { get; set; } = WorkState.Pending;
        public long TerminalSeq { get; set; }
        public DateTimeOffset TerminalAt { get; set; }
    }

    private readonly object _gate = new();
    private readonly TimeProvider _time;
    private readonly Dictionary<Guid, Record> _records = new();
    private readonly HashSet<string> _closed = new(StringComparer.Ordinal);
    private long _seq;

    public WorkWaiters(TimeProvider? time = null) => _time = time ?? TimeProvider.System;

    public void Register(Guid workId, string connectionId, WorkKind kind = WorkKind.Capture)
    {
        lock (_gate)
        {
            Prune();
            if (_records.ContainsKey(workId)) throw new InvalidOperationException("workId already registered");
            var record = new Record { ConnectionId = connectionId, Kind = kind, Tcs = new(TaskCreationOptions.RunContinuationsAsynchronously) };
            _records[workId] = record;
            // Registration can race the pipe's disconnect cleanup; connection ids are never reused.
            if (_closed.Contains(connectionId)) Expire(record, new WorkOutcome(WorkOutcomeKind.AdapterLost));
        }
    }

    /// <summary>The current state of a record, or null if unknown or pruned.</summary>
    public WorkState? StateOf(Guid workId)
    {
        lock (_gate)
        {
            Prune();
            return _records.TryGetValue(workId, out var r) ? r.State : null;
        }
    }

    /// <summary>Waits for the result. A timeout, cancellation or loss expires the record (it is kept, not deleted), so a later result is Late.</summary>
    public async Task<WorkOutcome> Await(Guid workId, TimeSpan timeout, CancellationToken ct)
    {
        Record record;
        lock (_gate)
        {
            if (!_records.TryGetValue(workId, out record!)) throw new InvalidOperationException("workId not registered");
        }
        try
        {
            return await record.Tcs.Task.WaitAsync(timeout, ct).ConfigureAwait(false);
        }
        catch (Exception e) when (e is TimeoutException or OperationCanceledException)
        {
            lock (_gate)
            {
                // A result accepted at the very moment of the timeout still wins.
                if (record.Tcs.Task.IsCompletedSuccessfully) return record.Tcs.Task.Result;
                Expire(record, new WorkOutcome(e is TimeoutException ? WorkOutcomeKind.TimedOut : WorkOutcomeKind.Cancelled));
                return record.Tcs.Task.Result;
            }
        }
    }

    /// <summary>Atomically decides what to do with a result: only a Pending record of this connection and kind is accepted.</summary>
    public AcceptResult TryAccept(Guid workId, string connectionId, WorkKind kind, WorkOutcome outcome)
    {
        lock (_gate)
        {
            Prune();
            if (!_records.TryGetValue(workId, out var r) || r.ConnectionId != connectionId || r.Kind != kind) return AcceptResult.Unknown;
            switch (r.State)
            {
                case WorkState.Completed: return AcceptResult.Duplicate;
                case WorkState.Expired: return AcceptResult.Late;
            }
            // Keep the completed task until Await consumes it: a fast add-in may reply before Await starts.
            r.State = WorkState.Completed;
            MarkTerminal(r);
            r.Tcs.TrySetResult(outcome);
            return AcceptResult.Accepted;
        }
    }

    public AcceptResult TryAccept(Guid workId, string connectionId, CaptureResult result) =>
        TryAccept(workId, connectionId, WorkKind.Capture, new WorkOutcome(WorkOutcomeKind.Completed, result));

    public AcceptResult TryAccept(Guid workId, string connectionId, FocusResult result) =>
        TryAccept(workId, connectionId, WorkKind.Focus, new WorkOutcome(WorkOutcomeKind.Completed, Focus: result));

    /// <summary>Connection lost: expires every pending record of it, completing its waiter with <see cref="WorkOutcomeKind.AdapterLost"/>.</summary>
    public void FailConnection(string connectionId)
    {
        lock (_gate)
        {
            _closed.Add(connectionId);
            foreach (var r in _records.Values)
                if (r.ConnectionId == connectionId && r.State == WorkState.Pending) Expire(r, new WorkOutcome(WorkOutcomeKind.AdapterLost));
            Prune();
        }
    }

    private void Expire(Record r, WorkOutcome outcome)
    {
        r.State = WorkState.Expired;
        MarkTerminal(r);
        r.Tcs.TrySetResult(outcome);
    }

    private void MarkTerminal(Record r)
    {
        r.TerminalSeq = ++_seq;
        r.TerminalAt = _time.GetUtcNow();
    }

    private void Prune()
    {
        var now = _time.GetUtcNow();
        var terminal = new List<KeyValuePair<Guid, Record>>();
        foreach (var kv in _records)
            if (kv.Value.State != WorkState.Pending) terminal.Add(kv);
        var live = new List<KeyValuePair<Guid, Record>>();
        foreach (var kv in terminal)
        {
            if (now - kv.Value.TerminalAt >= TerminalTtl) _records.Remove(kv.Key);
            else live.Add(kv);
        }
        if (live.Count <= MaxTerminalRecords) return;
        live.Sort((a, b) => a.Value.TerminalSeq.CompareTo(b.Value.TerminalSeq));
        for (var i = 0; i < live.Count - MaxTerminalRecords; i++) _records.Remove(live[i].Key);
    }
}
