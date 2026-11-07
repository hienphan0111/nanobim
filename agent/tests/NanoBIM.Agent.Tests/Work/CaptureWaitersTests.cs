using System.Text.Json.Nodes;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Work;

public class CaptureWaitersTests
{
    internal static CaptureResult Result(Guid id) =>
        new(id, true, null, "doc", 3, 3, "view", "a.png", 10, 10, null, Array.Empty<string>());

    [Fact]
    public async Task Result_before_await_is_retained_and_duplicate_is_ignored()
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.True(w.TryComplete(id, "A", Result(id)));
        Assert.False(w.TryComplete(id, "A", Result(id)));
        w.FailConnection("A");
        Assert.Equal(CaptureOutcomeKind.Completed, (await w.Await(id, TimeSpan.Zero, CancellationToken.None)).Kind);
        Assert.Null(w.OwnerOf(id));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Disconnect_before_await_is_retained_even_when_registration_races(bool registerAfterDisconnect)
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        if (!registerAfterDisconnect) w.Register(id, "A");
        w.FailConnection("A");
        if (registerAfterDisconnect) w.Register(id, "A");
        Assert.False(w.TryComplete(id, "A", Result(id)));
        Assert.Equal(CaptureOutcomeKind.AdapterLost, (await w.Await(id, TimeSpan.Zero, CancellationToken.None)).Kind);
        Assert.Null(w.OwnerOf(id));
    }

    [Fact]
    public async Task Owner_completes_the_awaited_task()
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        var task = w.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.True(w.TryComplete(id, "A", Result(id)));
        var o = await task;
        Assert.Equal(CaptureOutcomeKind.Completed, o.Kind);
        Assert.Equal("a.png", o.Result!.FileName);
    }

    [Fact]
    public async Task Foreign_unknown_and_duplicate_completions_are_ignored()
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.False(w.TryComplete(id, "B", Result(id)));
        Assert.False(w.TryComplete(Guid.NewGuid(), "A", Result(id)));
        var task = w.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(task.IsCompleted);
        Assert.True(w.TryComplete(id, "A", Result(id)));
        Assert.False(w.TryComplete(id, "A", Result(id)));
        Assert.Equal(CaptureOutcomeKind.Completed, (await task).Kind);
    }

    [Fact]
    public async Task Disconnect_fails_only_that_connections_waiters_as_adapter_lost()
    {
        var w = new CaptureWaiters();
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        w.Register(a, "A");
        w.Register(b, "B");
        var ta = w.Await(a, TimeSpan.FromSeconds(5), CancellationToken.None);
        var tb = w.Await(b, TimeSpan.FromMilliseconds(50), CancellationToken.None);
        w.FailConnection("A");
        Assert.Equal(CaptureOutcomeKind.AdapterLost, (await ta).Kind);
        Assert.Equal(CaptureOutcomeKind.TimedOut, (await tb).Kind);
    }

    [Fact]
    public async Task Timeout_returns_timeout_and_a_later_result_is_ignored()
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.Equal(CaptureOutcomeKind.TimedOut, (await w.Await(id, TimeSpan.FromMilliseconds(20), CancellationToken.None)).Kind);
        Assert.False(w.TryComplete(id, "A", Result(id)));
        Assert.Null(w.OwnerOf(id));
    }

    [Fact]
    public async Task Cancellation_returns_cancelled()
    {
        var w = new CaptureWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        using var cts = new CancellationTokenSource();
        var task = w.Await(id, TimeSpan.FromSeconds(5), cts.Token);
        cts.Cancel();
        Assert.Equal(CaptureOutcomeKind.Cancelled, (await task).Kind);
    }

    [Fact]
    public void Capture_item_json_has_the_const_limits_and_queue_counts_it_as_busy()
    {
        var q = new AdapterWorkQueue();
        var item = new AdapterCaptureWorkItem(Guid.NewGuid(), "doc", 3, "v", null, "/tmp/x");
        Assert.True(q.TryEnqueue("A", item));
        Assert.True(q.IsBusy("A"));
        Assert.False(q.TryEnqueue("A", WorkItem()));
        var failed = new List<Guid>();
        q.OnWorkFailed += failed.Add;
        Assert.True(q.FailConnection("A"));
        Assert.Equal(new[] { item.WorkId }, failed);
        var j = item.ToJson();
        Assert.Null(j["elementRefs"]);
        Assert.Equal(2048, j["limits"]!["maxPixels"]!.GetValue<long>());
    }

    private static AdapterWorkItem WorkItem() => AdapterWorkQueueTests.Item();
}
