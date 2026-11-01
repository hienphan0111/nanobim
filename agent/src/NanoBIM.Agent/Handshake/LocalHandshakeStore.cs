namespace NanoBIM.Agent.Handshake;

public sealed record StoredHandshake(string ExpectedAdapterBuildHash, string AdapterContractVersion);

/// <summary>In-process, bounded store of local handshakes keyed by project. Evicts the least recently written project beyond <see cref="Capacity"/>; reads do not change order.</summary>
public sealed class LocalHandshakeStore
{
    public const int Capacity = 64;

    private readonly object _gate = new();
    private readonly Dictionary<Guid, StoredHandshake> _values = new();
    private readonly LinkedList<Guid> _order = new(); // first = oldest write
    private readonly Dictionary<Guid, LinkedListNode<Guid>> _nodes = new();

    public void Put(Guid projectId, StoredHandshake value)
    {
        ArgumentNullException.ThrowIfNull(value);
        lock (_gate)
        {
            if (_nodes.TryGetValue(projectId, out var node))
            {
                _order.Remove(node);
                _order.AddLast(node);
            }
            else
            {
                if (_values.Count >= Capacity)
                {
                    var oldest = _order.First!;
                    _order.RemoveFirst();
                    _nodes.Remove(oldest.Value);
                    _values.Remove(oldest.Value);
                }
                _nodes[projectId] = _order.AddLast(projectId);
            }
            _values[projectId] = value;
        }
    }

    public bool TryGet(Guid projectId, out StoredHandshake value)
    {
        lock (_gate)
        {
            return _values.TryGetValue(projectId, out value!);
        }
    }

    public override string ToString() => "LocalHandshakeStore";
}
