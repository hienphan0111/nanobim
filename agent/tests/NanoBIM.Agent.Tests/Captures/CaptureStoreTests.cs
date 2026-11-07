using Xunit;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Captures;

namespace NanoBIM.Agent.Tests.Captures;

internal sealed class FakeTimeProvider(DateTimeOffset start) : TimeProvider
{
    private DateTimeOffset _now = start;
    public override DateTimeOffset GetUtcNow() => _now;
    public void Advance(TimeSpan by) => _now += by;
}

public sealed class CaptureStoreTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "capstore-" + Guid.NewGuid().ToString("N"), "captures");
    private readonly FakeTimeProvider _time = new(new DateTimeOffset(2026, 11, 6, 0, 0, 0, TimeSpan.Zero));
    private readonly CaptureStore _store;

    public CaptureStoreTests() => _store = new CaptureStore(_root, _time);

    public void Dispose()
    {
        var parent = Path.GetDirectoryName(_root)!;
        if (Directory.Exists(parent)) Directory.Delete(parent, true);
    }

    private StoredViewpoint AddOne()
    {
        var work = Guid.NewGuid();
        var dir = _store.CreateWorkDirectory(work);
        var file = Path.Combine(dir, "image.png");
        File.WriteAllBytes(file, [1, 2, 3]);
        var vp = new StoredViewpoint(Guid.NewGuid(), Guid.NewGuid(), work, new JsonObject(), file, new string('a', 64), 3);
        _store.Add(vp);
        return vp;
    }

    [Fact]
    public void Twenty_first_add_evicts_oldest_and_deletes_directory()
    {
        var first = AddOne();
        for (var i = 0; i < 19; i++) AddOne();
        Assert.True(Directory.Exists(Path.GetDirectoryName(first.FilePath)));
        var last = AddOne();
        Assert.Null(_store.TryGet(first.ViewpointId));
        Assert.False(Directory.Exists(Path.GetDirectoryName(first.FilePath)));
        Assert.NotNull(_store.TryGet(last.ViewpointId));
    }

    [Fact]
    public void Entry_expires_after_24h_and_files_are_deleted()
    {
        var vp = AddOne();
        _time.Advance(TimeSpan.FromHours(23) + TimeSpan.FromMinutes(59));
        Assert.NotNull(_store.TryGet(vp.ViewpointId));
        _time.Advance(TimeSpan.FromMinutes(1) + TimeSpan.FromSeconds(1));
        Assert.Null(_store.TryGet(vp.ViewpointId));
        Assert.False(Directory.Exists(Path.GetDirectoryName(vp.FilePath)));
    }

    [Fact]
    public void Add_drops_expired_entries()
    {
        var old = AddOne();
        _time.Advance(TimeSpan.FromHours(25));
        AddOne();
        Assert.False(Directory.Exists(Path.GetDirectoryName(old.FilePath)));
    }

    [Fact]
    public void Unknown_id_returns_null()
    {
        Assert.Null(_store.TryGet(Guid.NewGuid()));
    }

    [Fact]
    public void CreateWorkDirectory_is_empty_and_fails_on_second_call()
    {
        var id = Guid.NewGuid();
        var dir = _store.CreateWorkDirectory(id);
        Assert.True(Directory.Exists(dir));
        Assert.Empty(Directory.GetFileSystemEntries(dir));
        Assert.Throws<IOException>(() => _store.CreateWorkDirectory(id));
    }

    [Fact]
    public void DeleteWorkDirectory_is_idempotent()
    {
        var id = Guid.NewGuid();
        var dir = _store.CreateWorkDirectory(id);
        _store.DeleteWorkDirectory(id);
        _store.DeleteWorkDirectory(id);
        Assert.False(Directory.Exists(dir));
    }

    [Fact]
    public void Remove_deletes_files()
    {
        var vp = AddOne();
        _store.Remove(vp.ViewpointId);
        Assert.Null(_store.TryGet(vp.ViewpointId));
        Assert.False(Directory.Exists(Path.GetDirectoryName(vp.FilePath)));
    }

    [Fact]
    public void PurgeAll_removes_leftovers_from_a_previous_run()
    {
        var leftover = Path.Combine(_root, Guid.NewGuid().ToString("D"));
        Directory.CreateDirectory(leftover);
        File.WriteAllText(Path.Combine(leftover, "x.png"), "x");
        var vp = AddOne();
        _store.PurgeAll();
        Assert.False(Directory.Exists(leftover));
        Assert.Empty(Directory.GetFileSystemEntries(_root));
        Assert.Null(_store.TryGet(vp.ViewpointId));
    }

    [Fact]
    public void Add_rejects_a_file_outside_its_work_directory()
    {
        var work = Guid.NewGuid();
        _store.CreateWorkDirectory(work);
        var outside = Path.Combine(_root, "..", "elsewhere.png");
        var vp = new StoredViewpoint(Guid.NewGuid(), Guid.NewGuid(), work, new JsonObject(), outside, new string('a', 64), 3);
        Assert.Throws<ArgumentException>(() => _store.Add(vp));
        Assert.Null(_store.TryGet(vp.ViewpointId));
    }

    [Fact]
    public void Relative_root_is_rejected()
    {
        Assert.Throws<ArgumentException>(() => new CaptureStore("captures", _time));
    }

    [Fact]
    public void Stored_viewpoint_json_is_isolated_from_callers()
    {
        var work = Guid.NewGuid();
        var dir = _store.CreateWorkDirectory(work);
        var json = new JsonObject { ["name"] = "a" };
        var vp = new StoredViewpoint(Guid.NewGuid(), Guid.NewGuid(), work, json, Path.Combine(dir, "image.png"), new string('a', 64), 3);
        _store.Add(vp);
        json["name"] = "changed";
        _store.TryGet(vp.ViewpointId)!.Viewpoint["name"] = "changed again";
        Assert.Equal("a", (string?)_store.TryGet(vp.ViewpointId)!.Viewpoint["name"]);
    }

    [Fact]
    public void Re_adding_the_same_viewpoint_and_work_keeps_its_files()
    {
        var vp = AddOne();
        _store.Add(vp);
        Assert.True(File.Exists(vp.FilePath));
        Assert.NotNull(_store.TryGet(vp.ViewpointId));
    }

    [Fact]
    public void PurgeAll_without_root_is_a_noop()
    {
        _store.PurgeAll();
    }

    [Fact]
    public void Concurrent_add_and_get_never_exceed_cap()
    {
        var ids = new System.Collections.Concurrent.ConcurrentBag<Guid>();
        Parallel.For(0, 100, i =>
        {
            ids.Add(AddOne().ViewpointId);
            foreach (var id in ids) _store.TryGet(id);
        });
        Assert.Equal(CaptureStore.MaxEntries, ids.Count(id => _store.TryGet(id) is not null));
        Assert.Equal(CaptureStore.MaxEntries, Directory.GetDirectories(_root).Length);
    }
}
