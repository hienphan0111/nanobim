using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Captures;

/// <summary>A captured viewpoint kept locally: the viewpoint JSON plus the image file that backs it.</summary>
/// <param name="ViewpointId">Key of the entry.</param>
/// <param name="WorkId">The capture work whose directory <c>captures\&lt;workId&gt;\</c> holds the file.</param>
/// <param name="Viewpoint">The stored viewpoint.json.</param>
/// <param name="FilePath">Absolute path of the image file.</param>
/// <param name="Sha256">Hex SHA-256 of the file.</param>
/// <param name="ByteLength">File length in bytes.</param>
/// <param name="ProjectId">The project the capture was made for (viewpoint.json has no projectId in its context).</param>
public sealed record StoredViewpoint(
    Guid ViewpointId,
    Guid WorkId,
    JsonObject Viewpoint,
    string FilePath,
    string Sha256,
    long ByteLength,
    Guid ProjectId = default);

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
        // A relative root would resolve against the working directory, possibly next to the executable.
        if (!Path.IsPathFullyQualified(root)) throw new ArgumentException("capture root must be an absolute path", nameof(root));
        _root = Path.GetFullPath(root);
        _time = time;
    }

    /// <summary><c>%LOCALAPPDATA%\NanoBIM\Agent\captures</c>.</summary>
    public static string DefaultRoot()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (string.IsNullOrEmpty(localAppData)) throw new InvalidOperationException("no local application data folder");
        return Path.Combine(localAppData, "NanoBIM", "Agent", "captures");
    }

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

    /// <summary>
    /// Stores a copy of the viewpoint. Throws <see cref="ArgumentException"/> if its file is not inside its work
    /// directory, since only that directory is deleted when the entry is dropped.
    /// </summary>
    public void Add(StoredViewpoint viewpoint)
    {
        var workDir = WorkPath(viewpoint.WorkId) + Path.DirectorySeparatorChar;
        if (!Path.GetFullPath(viewpoint.FilePath).StartsWith(workDir, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("viewpoint file must be inside its capture work directory", nameof(viewpoint));
        viewpoint = Copy(viewpoint);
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

    /// <summary>
    /// A copy of the entry (safe to use without the lock), or null if unknown or past the TTL (an expired entry is
    /// removed with its files).
    /// </summary>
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
            return Copy(_entries[i].Value);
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

    // JsonNode is mutable and not thread-safe, even for reads, so callers never share the stored instance.
    private static StoredViewpoint Copy(StoredViewpoint v) => v with { Viewpoint = (JsonObject)v.Viewpoint.DeepClone() };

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
