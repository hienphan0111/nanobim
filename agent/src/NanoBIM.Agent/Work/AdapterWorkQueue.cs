using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Work;

public enum AdapterWorkState { Queued, Reading }

/// <summary>One item of add-in work (addin-channel-work.json): a snapshot.read or a viewpoint.capture. DTO data only; never logged.</summary>
public abstract record AdapterWork(Guid WorkId, string DocumentKey, long Epoch)
{
    public abstract JsonObject ToJson();
}

/// <summary>A snapshot.read item.</summary>
public sealed record AdapterWorkItem(Guid WorkId, string DocumentKey, long Epoch, JsonObject Scope, IReadOnlyList<string> Fields)
    : AdapterWork(WorkId, DocumentKey, Epoch)
{
    public const long MaxElements = 10000;
    public const long MaxBytes = 33554432;

    public override JsonObject ToJson() => new()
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

/// <summary>A viewpoint.capture item. ElementRefs null means the current selection.</summary>
public sealed record AdapterCaptureWorkItem(Guid WorkId, string DocumentKey, long Epoch, string ViewUniqueId, IReadOnlyList<string>? ElementRefs, string OutputDirectory)
    : AdapterWork(WorkId, DocumentKey, Epoch)
{
    public const long MaxPixels = 2048;
    public const long MaxBytes = 8388608;
    public const long MaxElementRefs = 1000;

    public override JsonObject ToJson() => new()
    {
        ["workId"] = WorkId.ToString("D"),
        ["kind"] = "viewpoint.capture",
        ["documentKey"] = DocumentKey,
        ["epoch"] = Epoch,
        ["viewUniqueId"] = ViewUniqueId,
        ["elementRefs"] = ElementRefs is null ? null : new JsonArray(ElementRefs.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
        ["outputDirectory"] = OutputDirectory,
        ["limits"] = new JsonObject { ["maxPixels"] = MaxPixels, ["maxBytes"] = MaxBytes, ["maxElementRefs"] = MaxElementRefs },
    };
}

/// <summary>A viewpoint.focus item: activate the view and select the elements (empty clears the selection).</summary>
public sealed record AdapterFocusWorkItem(Guid WorkId, string DocumentKey, long Epoch, string ViewUniqueId, IReadOnlyList<string> ElementUniqueIds, bool HasCamera)
    : AdapterWork(WorkId, DocumentKey, Epoch)
{
    public override JsonObject ToJson() => new()
    {
        ["workId"] = WorkId.ToString("D"),
        ["kind"] = "viewpoint.focus",
        ["documentKey"] = DocumentKey,
        ["epoch"] = Epoch,
        ["viewUniqueId"] = ViewUniqueId,
        ["elementUniqueIds"] = new JsonArray(ElementUniqueIds.Select(r => (JsonNode?)JsonValue.Create(r)).ToArray()),
        ["hasCamera"] = HasCamera,
    };
}

/// <summary>Per add-in connection queue (keyed by ConnectionContext.ConnectionId) holding at most one item. Every operation runs under one lock.</summary>
public sealed class AdapterWorkQueue
{
    private readonly object _gate = new();
    private readonly Dictionary<string, (AdapterWork Item, AdapterWorkState State)> _byConnection = new(StringComparer.Ordinal);

    /// <summary>Raised (outside the lock) with the work id when a connection's item is failed by <see cref="FailConnection"/>.</summary>
    public event Action<Guid>? OnWorkFailed;

    // Connections that started closing. Connection ids are unique per pipe connection (a reconnect with the same
    // sessionId gets a new one), so a closed id is rejected for good and a stale caller can never enqueue on it.
    private readonly HashSet<string> _closed = new(StringComparer.Ordinal);

    public bool TryEnqueue(string connectionId, AdapterWork item)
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
    public AdapterWork? TryTake(string connectionId)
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

    /// <summary>The item and its owning connection, or null when the work is no longer queued or running.</summary>
    public (string ConnectionId, AdapterWork Item)? Find(Guid workId)
    {
        lock (_gate)
        {
            foreach (var (connectionId, entry) in _byConnection)
                if (entry.Item.WorkId == workId) return (connectionId, entry.Item);
            return null;
        }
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
        AdapterWork item;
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
