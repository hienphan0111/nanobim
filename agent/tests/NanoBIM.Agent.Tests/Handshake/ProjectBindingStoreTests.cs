using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class ProjectBindingStoreTests
{
    private static ProjectBinding[] List(int n, string prefix = "k") =>
        Enumerable.Range(0, n).Select(i => new ProjectBinding(Guid.NewGuid(), "CLOUD", $"{prefix}{i}")).ToArray();

    [Fact]
    public void Replace_swaps_rather_than_merges()
    {
        var store = new ProjectBindingStore();
        var p = Guid.NewGuid();
        var a = List(3);
        var b = List(1);
        store.Replace(p, a);
        Assert.True(store.TryGet(p, out var got));
        Assert.Equal(a, got);
        store.Replace(p, b);
        Assert.True(store.TryGet(p, out got));
        Assert.Equal(b, got);
    }

    [Fact]
    public void Empty_list_removes_entry_and_frees_slot()
    {
        var store = new ProjectBindingStore();
        var ps = Enumerable.Range(0, ProjectBindingStore.Capacity).Select(_ => Guid.NewGuid()).ToArray();
        foreach (var p in ps) store.Replace(p, List(1));
        store.Replace(ps[10], Array.Empty<ProjectBinding>());
        Assert.False(store.TryGet(ps[10], out _));
        store.Replace(Guid.NewGuid(), List(1));
        Assert.True(store.TryGet(ps[0], out _)); // slot was free; nothing evicted
    }

    [Fact]
    public void The_65th_project_evicts_the_first_written()
    {
        var store = new ProjectBindingStore();
        var ps = Enumerable.Range(0, 65).Select(_ => Guid.NewGuid()).ToArray();
        foreach (var p in ps) store.Replace(p, List(1));
        Assert.False(store.TryGet(ps[0], out _));
        Assert.True(store.TryGet(ps[1], out _));
        Assert.True(store.TryGet(ps[64], out _));
    }

    [Fact]
    public void Rewriting_moves_to_newest_and_reads_do_not()
    {
        var store = new ProjectBindingStore();
        var ps = Enumerable.Range(0, 64).Select(_ => Guid.NewGuid()).ToArray();
        foreach (var p in ps) store.Replace(p, List(1));
        store.TryGet(ps[1], out _); // read: no refresh
        store.Replace(ps[0], List(1)); // write: refresh
        store.Replace(Guid.NewGuid(), List(1));
        Assert.True(store.TryGet(ps[0], out _));
        Assert.False(store.TryGet(ps[1], out _));
    }

    [Fact]
    public void Snapshot_is_isolated_from_the_caller_list()
    {
        var store = new ProjectBindingStore();
        var p = Guid.NewGuid();
        var src = List(2).ToList();
        store.Replace(p, src);
        src.Clear();
        Assert.True(store.TryGet(p, out var got));
        Assert.Equal(2, got.Count);
    }

    [Fact]
    public void Returned_snapshot_cannot_be_mutated_and_survives_replacement()
    {
        var store = new ProjectBindingStore();
        var p = Guid.NewGuid();
        var original = List(2);
        store.Replace(p, original);
        Assert.True(store.TryGet(p, out var snapshot));
        var list = Assert.IsAssignableFrom<IList<ProjectBinding>>(snapshot);
        Assert.Throws<NotSupportedException>(() => list[0] = List(1)[0]);
        store.Replace(p, List(3));
        Assert.Equal(original, snapshot);
    }

    [Fact]
    public async Task Concurrent_replace_and_get_never_observe_a_partial_list()
    {
        var store = new ProjectBindingStore();
        var p = Guid.NewGuid();
        var sets = new[] { List(5, "a"), List(7, "b"), List(9, "c") };
        store.Replace(p, sets[0]);
        var bad = 0;
        var writers = Enumerable.Range(0, 4).Select(w => Task.Run(() =>
        {
            for (var i = 0; i < 2000; i++) store.Replace(p, sets[(i + w) % 3]);
        }));
        var readers = Enumerable.Range(0, 4).Select(_ => Task.Run(() =>
        {
            for (var i = 0; i < 2000; i++)
            {
                if (!store.TryGet(p, out var got) || !sets.Any(s => s.SequenceEqual(got))) Interlocked.Increment(ref bad);
            }
        }));
        await Task.WhenAll(writers.Concat(readers));
        Assert.Equal(0, bad);
    }

    [Fact]
    public void ToString_is_only_the_type_name()
    {
        var store = new ProjectBindingStore();
        store.Replace(Guid.NewGuid(), new[] { new ProjectBinding(Guid.NewGuid(), "CLOUD", "SENTINEL-key") });
        Assert.Equal("ProjectBindingStore", store.ToString());
    }
}
