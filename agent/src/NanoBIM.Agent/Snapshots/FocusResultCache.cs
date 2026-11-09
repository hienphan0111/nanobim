using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Snapshots;

public sealed record FocusResultEntry(string PayloadHash, JsonObject Result);

/// <summary>A focus request that has been enqueued and not yet finished; same-key followers wait on <see cref="Result"/>.</summary>
internal sealed record FocusInFlight(string PayloadHash, TaskCompletionSource<JsonNode?> Result);

/// <summary>At most <see cref="Capacity"/> stored focus results, scoped per project, least recently used evicted. Returns copies.</summary>
public sealed class FocusResultCache
{
    public const int Capacity = 64;

    private readonly object _gate = new();

    /// <summary>Gate and in-flight registry shared by every focus method using this cache, so one (projectId, key) is one request across methods.</summary>
    internal object FlightGate { get; } = new();
    internal Dictionary<(Guid, string), FocusInFlight> InFlight { get; } = new();
    private readonly Dictionary<(Guid, string), LinkedListNode<((Guid, string) Key, FocusResultEntry Entry)>> _nodes = new();
    private readonly LinkedList<((Guid, string) Key, FocusResultEntry Entry)> _order = new();

    public bool TryGet(Guid projectId, string key, out string payloadHash, out JsonObject result)
    {
        lock (_gate)
        {
            if (!_nodes.TryGetValue((projectId, key), out var node)) { payloadHash = ""; result = null!; return false; }
            _order.Remove(node);
            _order.AddLast(node);
            payloadHash = node.Value.Entry.PayloadHash;
            result = (JsonObject)node.Value.Entry.Result.DeepClone();
            return true;
        }
    }

    public void Put(Guid projectId, string key, string payloadHash, JsonObject result)
    {
        lock (_gate)
        {
            var k = (projectId, key);
            if (_nodes.Remove(k, out var old)) _order.Remove(old);
            else if (_nodes.Count >= Capacity)
            {
                var lru = _order.First!;
                _order.RemoveFirst();
                _nodes.Remove(lru.Value.Key);
            }
            _nodes[k] = _order.AddLast((k, new FocusResultEntry(payloadHash, (JsonObject)result.DeepClone())));
        }
    }
}
