using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Snapshots;

public enum SnapshotState { Reading, Complete, Partial, Stale, Failed }

public sealed record SnapshotCoverage(long Expected, long Read, long Unsupported, long Failed);

/// <summary>One stored element (DTO data only; never logged) with its compact UTF-8 JSON byte size.</summary>
public sealed record StoredElement(JsonObject Element, int ByteSize);

/// <summary>A point-in-time copy of a snapshot record; safe to read without the store lock.</summary>
public sealed record SnapshotView(
    Guid SnapshotId,
    Guid ProjectId,
    string Context,
    string ScopeHash,
    long EpochStart,
    long EpochEnd,
    SnapshotState State,
    IReadOnlyList<StoredElement> Elements,
    long TotalBytes,
    SnapshotCoverage? Coverage,
    Guid WorkId,
    DateTimeOffset? FinishedAt,
    long NextSeq,
    Guid SessionId = default);

/// <summary>The terminal part of a chunk (addin-channel-snapshot-chunk.json "final").</summary>
public sealed record SnapshotFinal(SnapshotState State, long EpochEnd, SnapshotCoverage Coverage);

public enum ChunkOutcome
{
    /// <summary>Accepted; reply {continue: true}.</summary>
    Continue,
    /// <summary>The snapshot was evicted while running; reply {continue: false}. The work id is forgotten.</summary>
    Stop,
    /// <summary>Rejected; reply INVALID_REQUEST.</summary>
    Invalid,
}

/// <summary>
/// Bounded in-memory snapshot store: at most <see cref="MaxSnapshots"/> records, finished ones expire
/// <see cref="Retention"/> after they finished. All operations run under one lock.
/// </summary>
public sealed class SnapshotStore
{
    public const int MaxSnapshots = 4;
    public const long MaxElements = 10000;
    public const long MaxBytes = 33554432;
    public static readonly TimeSpan Retention = TimeSpan.FromMinutes(15);

    private static readonly JsonWriterOptions Compact = new() { Indented = false, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private sealed class Record
    {
        public required Guid SnapshotId, ProjectId, WorkId, SessionId;
        public required string Context, ScopeHash;
        public required long EpochStart;
        public required long Order;
        public long EpochEnd;
        public SnapshotState State = SnapshotState.Reading;
        public readonly List<StoredElement> Elements = new();
        public long TotalBytes;
        public SnapshotCoverage? Coverage;
        public DateTimeOffset? FinishedAt;
        public long NextSeq;
    }

    private readonly object _gate = new();
    private readonly TimeProvider _time;
    private readonly List<Record> _records = new();
    // Work ids of evicted snapshots that were still reading -> owning session; forgotten after their next chunk.
    private readonly Dictionary<Guid, Guid> _evictedWork = new();
    private long _order;

    public SnapshotStore(TimeProvider? time = null) => _time = time ?? TimeProvider.System;

    /// <summary>The element's byte size: the length of its compact UTF-8 JSON serialization.</summary>
    public static int MeasureBytes(JsonNode element)
    {
        ArgumentNullException.ThrowIfNull(element);
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer, Compact)) element.WriteTo(writer);
        return buffer.WrittenCount;
    }

    public SnapshotView Create(Guid snapshotId, Guid projectId, string context, string scopeHash, long epochStart, Guid workId, Guid sessionId)
    {
        lock (_gate)
        {
            RemoveExpired();
            while (_records.Count >= MaxSnapshots)
            {
                var oldest = _records.MinBy(r => r.Order)!;
                _records.Remove(oldest);
                if (oldest.State == SnapshotState.Reading) _evictedWork[oldest.WorkId] = oldest.SessionId;
            }
            var rec = new Record
            {
                SnapshotId = snapshotId, ProjectId = projectId, WorkId = workId, SessionId = sessionId,
                Context = context, ScopeHash = scopeHash, EpochStart = epochStart, EpochEnd = epochStart, Order = ++_order,
            };
            _records.Add(rec);
            return View(rec);
        }
    }

    public bool TryGet(Guid snapshotId, out SnapshotView view)
    {
        lock (_gate)
        {
            RemoveExpired();
            var rec = _records.Find(r => r.SnapshotId == snapshotId);
            view = rec is null ? null! : View(rec);
            return rec is not null;
        }
    }

    public int Count
    {
        get { lock (_gate) { RemoveExpired(); return _records.Count; } }
    }

    /// <summary>Marks the work's snapshot FAILED (e.g. the session disconnected). Unknown or finished work is ignored.</summary>
    public void OnWorkFailed(Guid workId)
    {
        lock (_gate)
        {
            _evictedWork.Remove(workId);
            var rec = _records.Find(r => r.WorkId == workId);
            if (rec is not null && rec.State == SnapshotState.Reading) Fail(rec);
        }
    }

    /// <summary>
    /// Applies a validated chunk. <paramref name="elements"/> is null when the payload was malformed: an owned,
    /// reading snapshot then fails. A work id that is unknown, belongs to another session, or is finished changes nothing.
    /// <paramref name="completeWork"/> is called (inside the lock) when the work item must leave the queue.
    /// </summary>
    public ChunkOutcome ApplyChunk(Guid workId, Guid sessionId, long seq, IReadOnlyList<(JsonObject Element, int ByteSize)>? elements, SnapshotFinal? final, Action<Guid> completeWork)
    {
        lock (_gate)
        {
            RemoveExpired();
            if (_evictedWork.TryGetValue(workId, out var evictedOwner))
            {
                if (evictedOwner != sessionId) return ChunkOutcome.Invalid;
                _evictedWork.Remove(workId);
                completeWork(workId);
                return ChunkOutcome.Stop;
            }
            var rec = _records.Find(r => r.WorkId == workId);
            if (rec is null || rec.SessionId != sessionId || rec.State != SnapshotState.Reading) return ChunkOutcome.Invalid;

            if (elements is null || seq != rec.NextSeq) return FailChunk(rec, workId, completeWork);
            long bytes = rec.TotalBytes;
            foreach (var (_, size) in elements) bytes += size;
            if (rec.Elements.Count + (long)elements.Count > MaxElements || bytes > MaxBytes) return FailChunk(rec, workId, completeWork);
            // COMPLETE requires an unchanged epoch and full required coverage (PRD 06 § State model).
            if (final is { State: SnapshotState.Complete } f
                && (f.EpochEnd != rec.EpochStart || f.Coverage.Read != f.Coverage.Expected
                    || f.Coverage.Unsupported != 0 || f.Coverage.Failed != 0
                    || f.Coverage.Read != rec.Elements.Count + (long)elements.Count))
                return FailChunk(rec, workId, completeWork);

            // Own each JSON tree so input mutations cannot change a snapshot or invalidate its byte accounting.
            foreach (var (el, size) in elements) rec.Elements.Add(new StoredElement((JsonObject)el.DeepClone(), size));
            rec.TotalBytes = bytes;
            rec.NextSeq++;
            if (final is not null)
            {
                rec.State = final.State;
                rec.EpochEnd = final.EpochEnd;
                rec.Coverage = final.Coverage;
                rec.FinishedAt = _time.GetUtcNow();
                completeWork(workId);
            }
            return ChunkOutcome.Continue;
        }
    }

    private ChunkOutcome FailChunk(Record rec, Guid workId, Action<Guid> completeWork)
    {
        Fail(rec);
        completeWork(workId);
        return ChunkOutcome.Invalid;
    }

    private void Fail(Record rec)
    {
        rec.State = SnapshotState.Failed;
        rec.EpochEnd = rec.EpochStart;
        rec.FinishedAt = _time.GetUtcNow();
    }

    private void RemoveExpired()
    {
        var now = _time.GetUtcNow();
        _records.RemoveAll(r => r.FinishedAt is { } t && now - t >= Retention);
    }

    private static SnapshotView View(Record r) => new(
        r.SnapshotId, r.ProjectId, r.Context, r.ScopeHash, r.EpochStart, r.EpochEnd, r.State,
        r.Elements.Select(e => new StoredElement((JsonObject)e.Element.DeepClone(), e.ByteSize)).ToArray(),
        r.TotalBytes, r.Coverage, r.WorkId, r.FinishedAt, r.NextSeq, r.SessionId);
}
