using System.Text.Json.Nodes;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Work;

public class WorkWaitersTests
{
    internal static CaptureResult Result(Guid id) =>
        new(id, true, null, "doc", 3, 3, "view", "a.png", 10, 10, null, Array.Empty<string>());

    [Fact]
    public async Task Result_before_await_is_retained_and_duplicate_is_ignored()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.Equal(AcceptResult.Accepted, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(AcceptResult.Duplicate, w.TryAccept(id, "A", Result(id)));
        w.FailConnection("A");
        Assert.Equal(WorkOutcomeKind.Completed, (await w.Await(id, TimeSpan.Zero, CancellationToken.None)).Kind);
        Assert.Equal(WorkState.Completed, w.StateOf(id));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Disconnect_before_await_is_retained_even_when_registration_races(bool registerAfterDisconnect)
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        if (!registerAfterDisconnect) w.Register(id, "A");
        w.FailConnection("A");
        if (registerAfterDisconnect) w.Register(id, "A");
        Assert.Equal(AcceptResult.Late, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(WorkOutcomeKind.AdapterLost, (await w.Await(id, TimeSpan.Zero, CancellationToken.None)).Kind);
        Assert.Equal(WorkState.Expired, w.StateOf(id));
    }

    [Fact]
    public async Task Owner_completes_the_awaited_task()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        var task = w.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.Equal(AcceptResult.Accepted, w.TryAccept(id, "A", Result(id)));
        var o = await task;
        Assert.Equal(WorkOutcomeKind.Completed, o.Kind);
        Assert.Equal("a.png", o.Result!.FileName);
    }

    [Fact]
    public async Task Foreign_unknown_and_duplicate_completions_are_ignored()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.Equal(AcceptResult.Unknown, w.TryAccept(id, "B", Result(id)));
        Assert.Equal(AcceptResult.Unknown, w.TryAccept(Guid.NewGuid(), "A", Result(id)));
        var task = w.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(task.IsCompleted);
        Assert.Equal(AcceptResult.Accepted, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(AcceptResult.Duplicate, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(WorkOutcomeKind.Completed, (await task).Kind);
    }

    [Fact]
    public async Task Disconnect_fails_only_that_connections_waiters_as_adapter_lost()
    {
        var w = new WorkWaiters();
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        w.Register(a, "A");
        w.Register(b, "B");
        var ta = w.Await(a, TimeSpan.FromSeconds(5), CancellationToken.None);
        var tb = w.Await(b, TimeSpan.FromMilliseconds(50), CancellationToken.None);
        w.FailConnection("A");
        Assert.Equal(WorkOutcomeKind.AdapterLost, (await ta).Kind);
        Assert.Equal(WorkOutcomeKind.TimedOut, (await tb).Kind);
    }

    [Fact]
    public async Task Timeout_returns_timeout_and_a_later_result_is_ignored()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        Assert.Equal(WorkOutcomeKind.TimedOut, (await w.Await(id, TimeSpan.FromMilliseconds(20), CancellationToken.None)).Kind);
        Assert.Equal(AcceptResult.Late, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(WorkState.Expired, w.StateOf(id));
    }

    [Fact]
    public async Task Cancellation_returns_cancelled()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A");
        using var cts = new CancellationTokenSource();
        var task = w.Await(id, TimeSpan.FromSeconds(5), cts.Token);
        cts.Cancel();
        Assert.Equal(WorkOutcomeKind.Cancelled, (await task).Kind);
    }

    [Fact]
    public async Task Cancellation_expires_the_record_and_a_later_result_is_late()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A", WorkKind.Focus);
        using var cts = new CancellationTokenSource();
        var task = w.Await(id, TimeSpan.FromSeconds(5), cts.Token);
        cts.Cancel();
        await task;
        Assert.Equal(AcceptResult.Late, w.TryAccept(id, "A", WorkKind.Focus, new WorkOutcome(WorkOutcomeKind.Completed)));
    }

    [Fact]
    public void Kind_mismatch_is_unknown_and_leaves_the_record_pending()
    {
        var w = new WorkWaiters();
        var id = Guid.NewGuid();
        w.Register(id, "A", WorkKind.Focus);
        Assert.Equal(AcceptResult.Unknown, w.TryAccept(id, "A", Result(id)));
        Assert.Equal(WorkState.Pending, w.StateOf(id));
    }

    [Fact]
    public void Concurrent_duplicates_accept_exactly_one()
    {
        for (var i = 0; i < 300; i++)
        {
            var w = new WorkWaiters();
            var id = Guid.NewGuid();
            w.Register(id, "A");
            using var barrier = new Barrier(2);
            var results = new AcceptResult[2];
            var threads = Enumerable.Range(0, 2).Select(n => new Thread(() =>
            {
                barrier.SignalAndWait();
                results[n] = w.TryAccept(id, "A", Result(id));
            })).ToList();
            threads.ForEach(t => t.Start());
            threads.ForEach(t => t.Join());
            Assert.Equal(1, results.Count(r => r == AcceptResult.Accepted));
            Assert.Equal(1, results.Count(r => r == AcceptResult.Duplicate));
        }
    }

    [Fact]
    public void Terminal_records_are_pruned_after_ten_minutes_but_pending_ones_never()
    {
        var time = new Tests.Captures.FakeTimeProvider(new DateTimeOffset(2026, 11, 7, 0, 0, 0, TimeSpan.Zero));
        var w = new WorkWaiters(time);
        var done = Guid.NewGuid();
        var pending = Guid.NewGuid();
        w.Register(done, "A");
        w.Register(pending, "A");
        w.TryAccept(done, "A", Result(done));
        time.Advance(TimeSpan.FromMinutes(9));
        Assert.Equal(AcceptResult.Duplicate, w.TryAccept(done, "A", Result(done)));
        time.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(AcceptResult.Unknown, w.TryAccept(done, "A", Result(done)));
        time.Advance(TimeSpan.FromHours(5));
        Assert.Equal(WorkState.Pending, w.StateOf(pending));
        Assert.Equal(AcceptResult.Accepted, w.TryAccept(pending, "A", Result(pending)));
    }

    [Fact]
    public void Terminal_records_beyond_256_prune_the_oldest_first_and_never_a_pending_one()
    {
        var w = new WorkWaiters(new Tests.Captures.FakeTimeProvider(DateTimeOffset.UnixEpoch));
        var pending = Guid.NewGuid();
        w.Register(pending, "A");
        var ids = Enumerable.Range(0, WorkWaiters.MaxTerminalRecords + 5).Select(_ => Guid.NewGuid()).ToList();
        foreach (var id in ids)
        {
            w.Register(id, "A");
            w.TryAccept(id, "A", Result(id));
        }
        for (var i = 0; i < 5; i++) Assert.Null(w.StateOf(ids[i]));
        for (var i = 5; i < ids.Count; i++) Assert.Equal(WorkState.Completed, w.StateOf(ids[i]));
        Assert.Equal(WorkState.Pending, w.StateOf(pending));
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
