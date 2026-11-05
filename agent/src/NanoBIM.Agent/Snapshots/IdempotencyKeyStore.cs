namespace NanoBIM.Agent.Snapshots;

public sealed record IdempotencyEntry(string PayloadHash, Guid SnapshotId);

/// <summary>At most <see cref="Capacity"/> idempotency keys, scoped per project, least recently used evicted. Reads refresh recency.</summary>
public sealed class IdempotencyKeyStore
{
    public const int Capacity = 64;

    private readonly object _gate = new();
    private readonly Dictionary<(Guid, string), LinkedListNode<((Guid, string) Key, IdempotencyEntry Entry)>> _nodes = new();
    private readonly LinkedList<((Guid, string) Key, IdempotencyEntry Entry)> _order = new(); // first = least recently used

    public bool TryGet(Guid projectId, string key, out IdempotencyEntry entry)
    {
        lock (_gate)
        {
            if (!_nodes.TryGetValue((projectId, key), out var node)) { entry = null!; return false; }
            _order.Remove(node);
            _order.AddLast(node);
            entry = node.Value.Entry;
            return true;
        }
    }

    public void Put(Guid projectId, string key, IdempotencyEntry entry)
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
            _nodes[k] = _order.AddLast((k, entry));
        }
    }
}
