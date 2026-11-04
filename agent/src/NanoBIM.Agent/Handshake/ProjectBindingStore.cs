namespace NanoBIM.Agent.Handshake;

public sealed record ProjectBinding(Guid BindingId, string IdentityKind, string DocumentKey);

/// <summary>In-process, bounded store of project model bindings. Evicts the least recently written project beyond <see cref="Capacity"/>; reads do not change order.</summary>
public sealed class ProjectBindingStore
{
    public const int Capacity = 64;

    private readonly object _gate = new();
    private readonly Dictionary<Guid, IReadOnlyList<ProjectBinding>> _values = new();
    private readonly LinkedList<Guid> _order = new(); // first = oldest write
    private readonly Dictionary<Guid, LinkedListNode<Guid>> _nodes = new();

    public void Replace(Guid projectId, IReadOnlyList<ProjectBinding> bindings)
    {
        ArgumentNullException.ThrowIfNull(bindings);
        var snapshot = Array.AsReadOnly(bindings.ToArray());
        lock (_gate)
        {
            if (snapshot.Count == 0)
            {
                if (_nodes.Remove(projectId, out var gone)) _order.Remove(gone);
                _values.Remove(projectId);
                return;
            }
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
            _values[projectId] = snapshot;
        }
    }

    public bool TryGet(Guid projectId, out IReadOnlyList<ProjectBinding> bindings)
    {
        lock (_gate)
        {
            return _values.TryGetValue(projectId, out bindings!);
        }
    }

    public override string ToString() => "ProjectBindingStore";
}
