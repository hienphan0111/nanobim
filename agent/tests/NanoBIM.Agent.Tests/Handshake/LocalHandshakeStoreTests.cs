using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class LocalHandshakeStoreTests
{
    private static Guid Id(int i) => new(i, 0, 0, new byte[8]);
    private static StoredHandshake V(string s) => new("hash-" + s, "v-" + s);

    [Fact]
    public void Sixty_fifth_project_evicts_the_first()
    {
        var store = new LocalHandshakeStore();
        for (var i = 1; i <= 65; i++) store.Put(Id(i), V(i.ToString()));
        Assert.False(store.TryGet(Id(1), out _));
        for (var i = 2; i <= 65; i++) Assert.True(store.TryGet(Id(i), out _));
    }

    [Fact]
    public void Rewriting_a_project_refreshes_its_recency()
    {
        var store = new LocalHandshakeStore();
        for (var i = 1; i <= 64; i++) store.Put(Id(i), V(i.ToString()));
        store.Put(Id(1), V("again"));
        store.Put(Id(65), V("65"));
        Assert.True(store.TryGet(Id(1), out _));
        Assert.False(store.TryGet(Id(2), out _));
    }

    [Fact]
    public void Reads_do_not_refresh_recency()
    {
        var store = new LocalHandshakeStore();
        for (var i = 1; i <= 64; i++) store.Put(Id(i), V(i.ToString()));
        Assert.True(store.TryGet(Id(1), out _));
        store.Put(Id(65), V("65"));
        Assert.False(store.TryGet(Id(1), out _));
    }

    [Fact]
    public void Overwrite_replaces_both_values()
    {
        var store = new LocalHandshakeStore();
        store.Put(Id(1), new StoredHandshake("a", "1"));
        store.Put(Id(1), new StoredHandshake("b", "2"));
        Assert.True(store.TryGet(Id(1), out var v));
        Assert.Equal(new StoredHandshake("b", "2"), v);
    }

    [Fact]
    public async Task Concurrent_puts_never_exceed_capacity()
    {
        var store = new LocalHandshakeStore();
        var tasks = Enumerable.Range(0, 8).Select(t => Task.Run(() =>
        {
            var rnd = new Random(t);
            for (var i = 0; i < 1000; i++) store.Put(Id(rnd.Next(0, 500)), V(i.ToString()));
        })).ToArray();
        await Task.WhenAll(tasks);
        var present = Enumerable.Range(0, 500).Count(i => store.TryGet(Id(i), out _));
        Assert.True(present <= LocalHandshakeStore.Capacity);
    }

    [Fact]
    public void ToString_is_fixed()
    {
        var store = new LocalHandshakeStore();
        store.Put(Id(1), V("secret"));
        Assert.DoesNotContain("secret", store.ToString());
    }
}
