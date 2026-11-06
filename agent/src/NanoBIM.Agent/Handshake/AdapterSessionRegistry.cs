namespace NanoBIM.Agent.Handshake;

public sealed record AdapterSession(
    Guid SessionId,
    int ProcessId,
    int RevitMajor,
    string RevitBuild,
    string AdapterBuildHash,
    string AdapterContractVersion,
    DateTimeOffset ConnectedAt);

public sealed record ActiveView(string UniqueId, string Name, string ViewType);

public sealed record OpenDocument(string DocumentKey, string IdentityKind, string DisplayName, long Epoch, bool Active, ActiveView? ActiveView = null);

/// <summary>Thread-safe registry of connected Revit sessions. "Latest" is insertion order, never ConnectedAt.</summary>
public sealed class AdapterSessionRegistry
{
    public const int MaxSessions = 8;

    private readonly object _gate = new();
    private readonly Dictionary<string, (long Seq, AdapterSession Session, IReadOnlyList<OpenDocument> Documents)> _byConnection = new(StringComparer.Ordinal);
    private readonly HashSet<Guid> _sessionIds = new();
    private long _seq;

    public int Count
    {
        get { lock (_gate) return _byConnection.Count; }
    }

    public bool TryAdd(string connectionId, AdapterSession session)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(session);
        lock (_gate)
        {
            if (_byConnection.Count >= MaxSessions) return false;
            if (_byConnection.ContainsKey(connectionId)) return false;
            if (!_sessionIds.Add(session.SessionId)) return false;
            _byConnection[connectionId] = (++_seq, session, Array.Empty<OpenDocument>());
            return true;
        }
    }

    public void Remove(string connectionId)
    {
        if (connectionId is null) return;
        lock (_gate)
        {
            if (_byConnection.Remove(connectionId, out var entry)) _sessionIds.Remove(entry.Session.SessionId);
        }
    }

    public bool TryGetSessionId(string connectionId, out Guid sessionId)
    {
        lock (_gate)
        {
            if (connectionId is not null && _byConnection.TryGetValue(connectionId, out var e)) { sessionId = e.Session.SessionId; return true; }
            sessionId = default;
            return false;
        }
    }

    public bool TryGetConnectionId(Guid sessionId, out string connectionId)
    {
        lock (_gate)
        {
            foreach (var (id, e) in _byConnection)
            {
                if (e.Session.SessionId == sessionId) { connectionId = id; return true; }
            }
            connectionId = "";
            return false;
        }
    }

    /// <summary>Atomically swaps the connection's document list; false when the connection has no session.</summary>
    public bool TryReplaceDocuments(string connectionId, IReadOnlyList<OpenDocument> documents)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(documents);
        // Read-only wrapper: a Snapshot() caller cannot cast the list back to an array and mutate the stored copy.
        var copy = Array.AsReadOnly(documents.ToArray());
        lock (_gate)
        {
            if (!_byConnection.TryGetValue(connectionId, out var e)) return false;
            _byConnection[connectionId] = (e.Seq, e.Session, copy);
            return true;
        }
    }

    /// <summary>
    /// For captureViewpoint: whether <paramref name="documentKey"/> is the active document on the connection, and its active
    /// view's uniqueId. The view is returned only for the active document; unknown connection or document is (false, null).
    /// </summary>
    public (bool IsActive, string? ActiveViewUniqueId) GetActiveView(string connectionId, string documentKey)
    {
        lock (_gate)
        {
            if (connectionId is null || documentKey is null || !_byConnection.TryGetValue(connectionId, out var e)) return (false, null);
            var doc = e.Documents.FirstOrDefault(d => string.Equals(d.DocumentKey, documentKey, StringComparison.Ordinal));
            if (doc is null || !doc.Active) return (false, null);
            return (true, doc.ActiveView?.UniqueId);
        }
    }

    /// <summary>All sessions with their document lists, ordered by connection sequence.</summary>
    public IReadOnlyList<(long Seq, AdapterSession Session, IReadOnlyList<OpenDocument> Documents)> Snapshot()
    {
        lock (_gate) return _byConnection.Values.OrderBy(v => v.Seq).ToArray();
    }

    public bool TryGetLatest(out AdapterSession session)
    {
        lock (_gate)
        {
            var found = false;
            long best = -1;
            session = null!;
            foreach (var (seq, s, _) in _byConnection.Values)
            {
                if (seq > best) { best = seq; session = s; found = true; }
            }
            return found;
        }
    }
}
