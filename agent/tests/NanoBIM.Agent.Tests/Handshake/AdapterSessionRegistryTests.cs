using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class AdapterSessionRegistryTests
{
    private static AdapterSession S(int n, DateTimeOffset? at = null) =>
        new(new Guid(n, 0, 0, new byte[8]), 100 + n, 2025, "b", new string('a', 64), "2.1", at ?? DateTimeOffset.UnixEpoch);

    [Fact]
    public void Empty_registry_has_no_latest() => Assert.False(new AdapterSessionRegistry().TryGetLatest(out _));

    [Fact]
    public void Duplicate_session_id_or_connection_is_rejected()
    {
        var r = new AdapterSessionRegistry();
        Assert.True(r.TryAdd("a", S(1)));
        Assert.False(r.TryAdd("b", S(1)));
        Assert.False(r.TryAdd("a", S(2)));
        Assert.Equal(1, r.Count);
        Assert.True(r.TryGetLatest(out var s));
        Assert.Equal(S(1), s);
    }

    [Fact]
    public void Remove_only_removes_that_connection_and_unknown_is_noop()
    {
        var r = new AdapterSessionRegistry();
        r.TryAdd("a", S(1));
        r.TryAdd("b", S(2));
        r.Remove("zzz");
        r.Remove("a");
        Assert.Equal(1, r.Count);
        Assert.True(r.TryGetLatest(out var s));
        Assert.Equal(S(2), s);
        Assert.True(r.TryAdd("c", S(1))); // session id freed by Remove
    }

    [Fact]
    public void Latest_is_insertion_order_not_connected_at()
    {
        var r = new AdapterSessionRegistry();
        var t = DateTimeOffset.UnixEpoch;
        r.TryAdd("a", S(1, t.AddHours(5)));
        r.TryAdd("b", S(2, t));
        Assert.True(r.TryGetLatest(out var s));
        Assert.Equal(S(2, t), s);
        r.Remove("b");
        Assert.True(r.TryGetLatest(out s));
        Assert.Equal(S(1, t.AddHours(5)), s);
    }

    [Fact]
    public void Ninth_session_is_rejected()
    {
        var r = new AdapterSessionRegistry();
        for (var i = 1; i <= 8; i++) Assert.True(r.TryAdd("c" + i, S(i)));
        Assert.False(r.TryAdd("c9", S(9)));
        Assert.Equal(8, r.Count);
    }

    [Fact]
    public async Task Concurrent_add_remove_stays_consistent()
    {
        var r = new AdapterSessionRegistry();
        await Task.WhenAll(Enumerable.Range(0, 8).Select(t => Task.Run(() =>
        {
            for (var i = 0; i < 1000; i++)
            {
                var id = "t" + t;
                r.TryAdd(id, S(t * 10000 + i + 1));
                r.TryGetLatest(out _);
                if (i % 3 != 0) r.Remove(id);
            }
        })));
        // Each thread owns one connection id and its last iteration (i = 999) keeps its session.
        Assert.Equal(8, r.Count);
        for (var t = 0; t < 8; t++) r.Remove("t" + t);
        Assert.Equal(0, r.Count);
        Assert.False(r.TryGetLatest(out _));
    }
}
