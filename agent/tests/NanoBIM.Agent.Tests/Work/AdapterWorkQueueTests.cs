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
        var s = Guid.NewGuid();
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
        var s = Guid.NewGuid();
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
        q.TryEnqueue(Guid.NewGuid(), Item());
        Assert.Null(q.TryTake(Guid.NewGuid()));
    }

    [Fact]
    public async Task Concurrent_takes_give_exactly_one_winner()
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid();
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
        var s = Guid.NewGuid();
        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => q.TryEnqueue(s, Item()))));
        Assert.Single(results, r => r);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void FailSession_raises_callback_once_for_queued_or_reading(bool take)
    {
        var q = new AdapterWorkQueue();
        var s = Guid.NewGuid();
        var item = Item();
        var failed = new List<Guid>();
        q.OnWorkFailed += failed.Add;
        q.TryEnqueue(s, item);
        if (take) q.TryTake(s);
        Assert.True(q.FailSession(s));
        Assert.False(q.FailSession(s));
        Assert.Equal(new[] { item.WorkId }, failed);
        Assert.True(q.TryEnqueue(s, Item()));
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
