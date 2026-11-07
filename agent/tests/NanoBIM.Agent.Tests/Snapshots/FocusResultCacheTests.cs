using System.Text.Json.Nodes;
using NanoBIM.Agent.Snapshots;
using Xunit;

namespace NanoBIM.Agent.Tests.Snapshots;

public class FocusResultCacheTests
{
    [Fact]
    public void The_65th_key_evicts_the_least_recently_used()
    {
        var c = new FocusResultCache();
        var p = Guid.NewGuid();
        for (var i = 0; i < 64; i++) c.Put(p, "k" + i, "h", new JsonObject());
        Assert.True(c.TryGet(p, "k0", out _, out _)); // refreshes k0, so k1 is now the LRU
        c.Put(p, "k64", "h", new JsonObject());
        Assert.False(c.TryGet(p, "k1", out _, out _));
        Assert.True(c.TryGet(p, "k0", out _, out _));
        Assert.True(c.TryGet(p, "k64", out _, out _));
    }

    [Fact]
    public void Keys_are_scoped_per_project()
    {
        var c = new FocusResultCache();
        c.Put(Guid.NewGuid(), "k", "h", new JsonObject());
        Assert.False(c.TryGet(Guid.NewGuid(), "k", out _, out _));
    }

    [Fact]
    public void Stored_and_returned_results_are_copies()
    {
        var c = new FocusResultCache();
        var p = Guid.NewGuid();
        var original = new JsonObject { ["state"] = "APPLIED" };
        c.Put(p, "k", "h", original);
        original["state"] = "CHANGED";
        Assert.True(c.TryGet(p, "k", out var hash, out var first));
        Assert.Equal("h", hash);
        first["state"] = "CHANGED";
        Assert.True(c.TryGet(p, "k", out _, out var second));
        Assert.Equal("APPLIED", (string?)second["state"]);
    }
}
