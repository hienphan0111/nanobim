using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Captures;

/// <summary>A captured viewpoint kept locally: the viewpoint JSON plus the image file that backs it.</summary>
/// <param name="ViewpointId">Key of the entry.</param>
/// <param name="WorkId">The capture work whose directory <c>captures\&lt;workId&gt;\</c> holds the file.</param>
/// <param name="Viewpoint">The stored viewpoint.json.</param>
/// <param name="FilePath">Absolute path of the image file.</param>
/// <param name="Sha256">Hex SHA-256 of the file.</param>
/// <param name="ByteLength">File length in bytes.</param>
public sealed record StoredViewpoint(
    Guid ViewpointId,
    Guid WorkId,
    JsonObject Viewpoint,
    string FilePath,
    string Sha256,
    long ByteLength);

// shortcut: local, in-memory viewpoints; upload to the server (READY image + immutable Viewpoint, 06 step 2) replaces this.
/// <summary>
/// Bounded in-memory store of captured viewpoints. Owns the capture directories under its root and deletes
/// their files whenever it drops an entry. At most <see cref="MaxEntries"/> entries, each valid for <see cref="Ttl"/>
/// (checked lazily on access and on each <see cref="Add"/>). Thread-safe.
/// </summary>
public sealed class CaptureStore
{
    public const int MaxEntries = 20;
    public static readonly TimeSpan Ttl = TimeSpan.FromHours(24);

    private sealed record Entry(StoredViewpoint Value, DateTimeOffset AddedAt);

    private readonly string _root;
    private readonly TimeProvider _time;
    private readonly object _gate = new();
    private readonly List<Entry> _entries = new(); // oldest first

    /// <param name="root">The captures directory, e.g. <c>&lt;agent data dir&gt;\captures</c>.</param>
    public CaptureStore(string root, TimeProvider time)
    {
        _root = Path.GetFullPath(root);
        _time = time;
    }

    /// <summary><c>%LOCALAPPDATA%\NanoBIM\Agent\captures</c>.</summary>
    public static string DefaultRoot() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NanoBIM", "Agent", "captures");

    /// <summary>Creates the empty directory for a work. Throws <see cref="IOException"/> if it already exists.</summary>
    public string CreateWorkDirectory(Guid workId)
    {
        var path = WorkPath(workId);
        lock (_gate)
        {
            Directory.CreateDirectory(_root);
            if (Directory.Exists(path) || File.Exists(path))
                throw new IOException($"capture work directory already exists: {workId}");
            Directory.CreateDirectory(path);
        }
        return path;
    }

    /// <summary>Deletes a work directory recursively; a missing directory is not an error.</summary>
    public void DeleteWorkDirectory(Guid workId)
    {
        lock (_gate) DeleteDir(WorkPath(workId));
    }

    public void Add(StoredViewpoint viewpoint)
    {
        lock (_gate)
        {
            ExpireLocked();
            var existing = _entries.FindIndex(e => e.Value.ViewpointId == viewpoint.ViewpointId);
            if (existing >= 0)
            {
                DropLocked(existing, deleteFiles: _entries[existing].Value.WorkId != viewpoint.WorkId);
            }
            _entries.Add(new Entry(viewpoint, _time.GetUtcNow()));
            while (_entries.Count > MaxEntries) DropLocked(0, deleteFiles: true);
        }
    }

    /// <summary>The entry, or null if unknown or past the TTL (an expired entry is removed with its files).</summary>
    public StoredViewpoint? TryGet(Guid viewpointId)
    {
        lock (_gate)
        {
            var i = _entries.FindIndex(e => e.Value.ViewpointId == viewpointId);
            if (i < 0) return null;
            if (IsExpired(_entries[i]))
            {
                DropLocked(i, deleteFiles: true);
                return null;
            }
            return _entries[i].Value;
        }
    }

    public void Remove(Guid viewpointId)
    {
        lock (_gate)
        {
            var i = _entries.FindIndex(e => e.Value.ViewpointId == viewpointId);
            if (i >= 0) DropLocked(i, deleteFiles: true);
        }
    }

    /// <summary>Forgets every entry and deletes everything under the captures root.</summary>
    public void PurgeAll()
    {
        lock (_gate)
        {
            _entries.Clear();
            if (!Directory.Exists(_root)) return;
            foreach (var dir in Directory.EnumerateDirectories(_root)) DeleteDir(dir);
            foreach (var file in Directory.EnumerateFiles(_root))
            {
                try { File.Delete(file); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    private string WorkPath(Guid workId) => Path.Combine(_root, workId.ToString("D"));

    private bool IsExpired(Entry e) => _time.GetUtcNow() - e.AddedAt > Ttl;

    private void ExpireLocked()
    {
        for (var i = _entries.Count - 1; i >= 0; i--)
            if (IsExpired(_entries[i])) DropLocked(i, deleteFiles: true);
    }

    private void DropLocked(int index, bool deleteFiles)
    {
        var entry = _entries[index];
        _entries.RemoveAt(index);
        if (deleteFiles) DeleteDir(WorkPath(entry.Value.WorkId));
    }

    private static void DeleteDir(string path)
    {
        try { if (Directory.Exists(path)) Directory.Delete(path, recursive: true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
