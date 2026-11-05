using NanoBIM.Agent.Snapshots;
using Xunit;

namespace NanoBIM.Agent.Tests.Snapshots;

public class IdempotencyKeyStoreTests
{
    [Fact]
    public void The_65th_key_evicts_the_least_recently_used()
    {
        var s = new IdempotencyKeyStore();
        var p = Guid.NewGuid();
        for (var i = 0; i < 64; i++) s.Put(p, "k" + i, new IdempotencyEntry("h", Guid.NewGuid()));
        Assert.True(s.TryGet(p, "k0", out _)); // refreshes k0, so k1 is now the LRU
        s.Put(p, "k64", new IdempotencyEntry("h", Guid.NewGuid()));
        Assert.False(s.TryGet(p, "k1", out _));
        Assert.True(s.TryGet(p, "k0", out _));
        Assert.True(s.TryGet(p, "k64", out _));
    }

    [Fact]
    public void Keys_are_scoped_per_project()
    {
        var s = new IdempotencyKeyStore();
        s.Put(Guid.NewGuid(), "k", new IdempotencyEntry("h", Guid.NewGuid()));
        Assert.False(s.TryGet(Guid.NewGuid(), "k", out _));
    }
}
