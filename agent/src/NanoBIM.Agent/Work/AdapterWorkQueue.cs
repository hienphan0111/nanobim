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

/// <summary>Per add-in connection queue (keyed by ConnectionContext.ConnectionId) holding at most one item. Every operation runs under one lock.</summary>
public sealed class AdapterWorkQueue
{
    private readonly object _gate = new();
    private readonly Dictionary<string, (AdapterWorkItem Item, AdapterWorkState State)> _byConnection = new(StringComparer.Ordinal);

    /// <summary>Raised (outside the lock) with the work id when a connection's item is failed by <see cref="FailConnection"/>.</summary>
    public event Action<Guid>? OnWorkFailed;

    // Connections that started closing. Connection ids are unique per pipe connection (a reconnect with the same
    // sessionId gets a new one), so a closed id is rejected for good and a stale caller can never enqueue on it.
    private readonly HashSet<string> _closed = new(StringComparer.Ordinal);

    public bool TryEnqueue(string connectionId, AdapterWorkItem item)
    {
        ArgumentNullException.ThrowIfNull(item);
        lock (_gate)
        {
            if (_closed.Contains(connectionId) || _byConnection.ContainsKey(connectionId)) return false;
            _byConnection[connectionId] = (item, AdapterWorkState.Queued);
            return true;
        }
    }

    /// <summary>Returns the QUEUED item once and moves it to READING.</summary>
    public AdapterWorkItem? TryTake(string connectionId)
    {
        lock (_gate)
        {
            if (!_byConnection.TryGetValue(connectionId, out var e) || e.State != AdapterWorkState.Queued) return null;
            _byConnection[connectionId] = (e.Item, AdapterWorkState.Reading);
            return e.Item;
        }
    }

    /// <summary>True when the connection has an item in any state (queued or reading).</summary>
    public bool IsBusy(string connectionId)
    {
        lock (_gate) return _byConnection.ContainsKey(connectionId);
    }

    public bool HasWork(string connectionId)
    {
        lock (_gate) return _byConnection.TryGetValue(connectionId, out var e) && e.State == AdapterWorkState.Queued;
    }

    /// <summary>Removes the item with this id, whatever its state, so the session may enqueue again.</summary>
    public bool Complete(Guid workId)
    {
        lock (_gate)
        {
            foreach (var (sid, e) in _byConnection)
            {
                if (e.Item.WorkId != workId) continue;
                _byConnection.Remove(sid);
                return true;
            }
            return false;
        }
    }

    /// <summary>
    /// Closes the connection atomically: later <see cref="TryEnqueue"/> calls for it fail, and the item admitted so far
    /// (queued or reading) is dropped with <see cref="OnWorkFailed"/> raised once. Returns true when an item was failed.
    /// </summary>
    public bool FailConnection(string connectionId)
    {
        AdapterWorkItem item;
        lock (_gate)
        {
            _closed.Add(connectionId);
            if (!_byConnection.Remove(connectionId, out var e)) return false;
            item = e.Item;
        }
        try { OnWorkFailed?.Invoke(item.WorkId); }
        catch (Exception) { /* a faulty subscriber must not break connection cleanup */ }
        return true;
    }
}
