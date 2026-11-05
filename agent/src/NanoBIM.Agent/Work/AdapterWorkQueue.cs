using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Work;

public enum AdapterWorkState { Queued, Reading }

/// <summary>A snapshot.read item (addin-channel-work.json). Holds DTO data only; never logged.</summary>
public sealed record AdapterWorkItem(Guid WorkId, string DocumentKey, long Epoch, JsonObject Scope, IReadOnlyList<string> Fields)
{
    public const long MaxElements = 10000;
    public const long MaxBytes = 33554432;

    public JsonObject ToJson() => new()
    {
        ["workId"] = WorkId.ToString("D"),
        ["kind"] = "snapshot.read",
        ["documentKey"] = DocumentKey,
        ["epoch"] = Epoch,
        ["scope"] = Scope.DeepClone(),
        ["fields"] = new JsonArray(Fields.Select(f => (JsonNode?)JsonValue.Create(f)).ToArray()),
        ["limits"] = new JsonObject { ["maxElements"] = MaxElements, ["maxBytes"] = MaxBytes },
    };
}

/// <summary>Per adapter session queue holding at most one item. Every operation runs under one lock.</summary>
public sealed class AdapterWorkQueue
{
    private readonly object _gate = new();
    private readonly Dictionary<Guid, (AdapterWorkItem Item, AdapterWorkState State)> _bySession = new();

    /// <summary>Raised (outside the lock) with the work id when a session's item is failed by <see cref="FailSession"/>.</summary>
    public event Action<Guid>? OnWorkFailed;

    // Sessions that started closing. Session ids are unique per connection and never reused, so entries stay.
    private readonly HashSet<Guid> _closed = new();

    public bool TryEnqueue(Guid sessionId, AdapterWorkItem item)
    {
        ArgumentNullException.ThrowIfNull(item);
        lock (_gate)
        {
            if (_closed.Contains(sessionId) || _bySession.ContainsKey(sessionId)) return false;
            _bySession[sessionId] = (item, AdapterWorkState.Queued);
            return true;
        }
    }

    /// <summary>Returns the QUEUED item once and moves it to READING.</summary>
    public AdapterWorkItem? TryTake(Guid sessionId)
    {
        lock (_gate)
        {
            if (!_bySession.TryGetValue(sessionId, out var e) || e.State != AdapterWorkState.Queued) return null;
            _bySession[sessionId] = (e.Item, AdapterWorkState.Reading);
            return e.Item;
        }
    }

    public bool HasWork(Guid sessionId)
    {
        lock (_gate) return _bySession.TryGetValue(sessionId, out var e) && e.State == AdapterWorkState.Queued;
    }

    /// <summary>Removes the item with this id, whatever its state, so the session may enqueue again.</summary>
    public bool Complete(Guid workId)
    {
        lock (_gate)
        {
            foreach (var (sid, e) in _bySession)
            {
                if (e.Item.WorkId != workId) continue;
                _bySession.Remove(sid);
                return true;
            }
            return false;
        }
    }

    /// <summary>
    /// Closes the session atomically: later <see cref="TryEnqueue"/> calls for it fail, and the item admitted so far
    /// (queued or reading) is dropped with <see cref="OnWorkFailed"/> raised once. Returns true when an item was failed.
    /// </summary>
    public bool FailSession(Guid sessionId)
    {
        AdapterWorkItem item;
        lock (_gate)
        {
            _closed.Add(sessionId);
            if (!_bySession.Remove(sessionId, out var e)) return false;
            item = e.Item;
        }
        try { OnWorkFailed?.Invoke(item.WorkId); }
        catch (Exception) { /* a faulty subscriber must not break connection cleanup */ }
        return true;
    }
}
