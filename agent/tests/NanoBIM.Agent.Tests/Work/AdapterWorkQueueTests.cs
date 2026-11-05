using System.Text.Json.Nodes;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Work;

public class AdapterWorkQueueTests
{
    internal static AdapterWorkItem Item(Guid? id = null) =>
        new(id ?? Guid.NewGuid(), "doc", 3, new JsonObject { ["kind"] = "ACTIVE_VIEW" }, new[] { "f" });

    [Fact]
    public void Second_enqueue_rejected_while_queued_or_reading_and_accepted_after_complete()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        var first = Item();
        Assert.True(q.TryEnqueue(s, first));
        Assert.False(q.TryEnqueue(s, Item()));
        Assert.NotNull(q.TryTake(s));
        Assert.False(q.TryEnqueue(s, Item()));
        Assert.True(q.Complete(first.WorkId));
        Assert.True(q.TryEnqueue(s, Item()));
    }

    [Fact]
    public void Take_returns_item_once_and_reading_item_is_not_handed_out_again()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        var item = Item();
        q.TryEnqueue(s, item);
        Assert.True(q.HasWork(s));
        Assert.Same(item, q.TryTake(s));
        Assert.False(q.HasWork(s));
        Assert.Null(q.TryTake(s));
    }

    [Fact]
    public void Take_on_other_session_gets_nothing()
    {
        var q = new AdapterWorkQueue();
        q.TryEnqueue("c1", Item());
        Assert.Null(q.TryTake("other"));
    }

    [Fact]
    public async Task Concurrent_takes_give_exactly_one_winner()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        for (var round = 0; round < 200; round++)
        {
            var item = Item();
            Assert.True(q.TryEnqueue(s, item));
            var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => q.TryTake(s))));
            Assert.Single(results, r => r is not null);
            q.Complete(item.WorkId);
        }
    }

    [Fact]
    public async Task Concurrent_enqueues_accept_exactly_one()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => q.TryEnqueue(s, Item()))));
        Assert.Single(results, r => r);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void FailConnection_raises_callback_once_for_queued_or_reading(bool take)
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        var item = Item();
        var failed = new List<Guid>();
        q.OnWorkFailed += failed.Add;
        q.TryEnqueue(s, item);
        if (take) q.TryTake(s);
        Assert.True(q.FailConnection(s));
        Assert.False(q.FailConnection(s));
        Assert.Equal(new[] { item.WorkId }, failed);
        Assert.False(q.TryEnqueue(s, Item()));
    }

    [Fact]
    public void Enqueue_after_connection_closing_is_rejected_even_when_it_had_no_item()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid().ToString();
        var failed = new List<Guid>();
        q.OnWorkFailed += failed.Add;
        Assert.False(q.FailConnection(s));
        Assert.False(q.TryEnqueue(s, Item()));
        Assert.False(q.HasWork(s));
        Assert.Empty(failed);
    }

    [Fact]
    public void Reconnect_with_new_connection_id_gets_fresh_open_queue_while_old_id_stays_rejected()
    {
        var q = new AdapterWorkQueue();
        var failed = new List<Guid>();
        q.OnWorkFailed += failed.Add;
        var old = Item();
        Assert.True(q.TryEnqueue("conn-1", old));
        q.TryTake("conn-1");
        Assert.True(q.FailConnection("conn-1"));
        Assert.False(q.TryEnqueue("conn-1", Item())); // stale caller holding the old id
        var fresh = Item();
        Assert.True(q.TryEnqueue("conn-2", fresh));
        Assert.Same(fresh, q.TryTake("conn-2"));
        Assert.Equal(new[] { old.WorkId }, failed);
    }

    [Fact]
    public void Empty_connection_that_closes_does_not_block_its_reconnect()
    {
        var q = new AdapterWorkQueue();
        Assert.False(q.FailConnection("conn-1"));
        Assert.False(q.TryEnqueue("conn-1", Item()));
        Assert.True(q.TryEnqueue("conn-2", Item()));
    }

    [Fact]
    public async Task Disconnect_racing_with_enqueue_never_orphans_an_item()
    {
        for (var i = 0; i < 200; i++)
        {
            var q = new AdapterWorkQueue();
            var s = Guid.NewGuid().ToString();
            var failed = new List<Guid>();
            q.OnWorkFailed += id => { lock (failed) failed.Add(id); };
            var a = Item();
            var b = Item();
            var admitted = new List<AdapterWorkItem>();
            var t1 = Task.Run(() => { if (q.TryEnqueue(s, a)) lock (admitted) admitted.Add(a); });
            var t2 = Task.Run(() => q.FailConnection(s));
            var t3 = Task.Run(() => { if (q.TryEnqueue(s, b)) lock (admitted) admitted.Add(b); });
            await Task.WhenAll(t1, t2, t3);
            Assert.False(q.HasWork(s));
            Assert.False(q.TryEnqueue(s, Item()));
            // Every admitted item is failed exactly once, or was never leaked.
            Assert.All(admitted, x => Assert.Single(failed, f => f == x.WorkId));
            Assert.Equal(admitted.Count, failed.Count);
            Assert.Null(q.TryTake(s));
        }
    }

    [Fact]
    public void ToJson_matches_work_contract_shape()
    {
        var j = Item().ToJson();
        Assert.Equal("snapshot.read", j["kind"]!.GetValue<string>());
        Assert.Equal(10000, j["limits"]!["maxElements"]!.GetValue<long>());
        Assert.Equal(33554432, j["limits"]!["maxBytes"]!.GetValue<long>());
    }
}
