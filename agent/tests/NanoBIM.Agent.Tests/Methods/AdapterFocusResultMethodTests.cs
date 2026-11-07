using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class AdapterFocusResultMethodTests
{
    private static AdapterSession S(int n) =>
        new(new Guid(n, 0, 0, new byte[8]), 100, 2025, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch);

    private sealed class Env
    {
        public AdapterWorkQueue Queue = new();
        public WorkWaiters Waiters = new();
        public MethodRegistry Methods = new();
        public AdapterSessionRegistry Sessions = new();
        public Env()
        {
            Sessions.TryAdd("A", S(1));
            Sessions.TryAdd("B", S(2));
            AdapterTakeWorkMethod.Register(Methods, Sessions, Queue);
            AdapterCaptureResultMethod.Register(Methods, Sessions, Queue, Waiters);
            AdapterFocusResultMethod.Register(Methods, Sessions, Queue, Waiters);
        }

        public Guid Start(string conn)
        {
            var item = new AdapterFocusWorkItem(Guid.NewGuid(), "doc", 7, "view", new[] { "e1" }, true);
            Assert.True(Queue.TryEnqueue(conn, item));
            Waiters.Register(item.WorkId, conn, WorkKind.Focus);
            return item.WorkId;
        }

        public Guid StartCapture(string conn)
        {
            var item = new AdapterCaptureWorkItem(Guid.NewGuid(), "doc", 7, "view", new[] { "e1" }, "/tmp/out");
            Assert.True(Queue.TryEnqueue(conn, item));
            Waiters.Register(item.WorkId, conn);
            return item.WorkId;
        }

        public async Task<JsonNode?> Call(string name, string conn, JsonNode? payload)
        {
            Assert.True(Methods.TryGet(name, out var r));
            return await r.Handler(payload, new ConnectionContext(conn), CancellationToken.None);
        }

        public Task<JsonNode?> Focus(string conn, JsonNode? payload) => Call(AdapterFocusResultMethod.Name, conn, payload);
    }

    private static JsonObject Applied(Guid id) => new()
    {
        ["workId"] = id.ToString("D"), ["status"] = "APPLIED", ["documentKey"] = "doc", ["epoch"] = 7, ["actualViewUniqueId"] = "view",
        ["selectedUniqueIds"] = new JsonArray("e1"), ["warnings"] = new JsonArray("CAMERA_NOT_RESTORED"), ["missingElementCount"] = 0,
    };

    private static void AssertSchema(string file, JsonNode node)
    {
        var dir = Path.Combine(Handshake.Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(dir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(dir, name!))));
        var v = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, file))).Evaluate(node, options);
        Assert.True(v.IsValid, System.Text.Json.JsonSerializer.Serialize(v));
    }

    [Fact]
    public async Task TakeWork_hands_out_a_focus_item_that_matches_the_contract()
    {
        var e = new Env();
        e.Start("A");
        var r = await e.Call(AdapterTakeWorkMethod.Name, "A", new JsonObject());
        Assert.Equal("viewpoint.focus", r!["work"]!["kind"]!.GetValue<string>());
        AssertSchema("addin-channel-work.json", r);
        Assert.False(e.Queue.TryEnqueue("A", Tests.Work.AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Valid_result_completes_the_waiter_and_frees_the_queue()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var p = Applied(id);
        AssertSchema("addin-channel-focus-result.json", p);
        Assert.Empty((JsonObject)(await e.Focus("A", p))!);
        var o = await task;
        Assert.Equal(WorkOutcomeKind.Completed, o.Kind);
        Assert.True(o.Focus!.Applied);
        Assert.Equal("view", o.Focus.ActualViewUniqueId);
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED" }, o.Focus.Warnings);
        Assert.False(e.Queue.IsBusy("A"));
    }

    [Fact]
    public async Task Failed_result_is_parsed()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var p = new JsonObject
        {
            ["workId"] = id.ToString("D"), ["status"] = "FAILED", ["failureCode"] = "TARGET_NOT_FOUND", ["documentKey"] = "doc", ["epoch"] = 7,
            ["selectedUniqueIds"] = new JsonArray(), ["warnings"] = new JsonArray(), ["missingElementCount"] = 2,
        };
        AssertSchema("addin-channel-focus-result.json", p);
        await e.Focus("A", p);
        var r = (await task).Focus!;
        Assert.False(r.Applied);
        Assert.Equal("TARGET_NOT_FOUND", r.FailureCode);
    }

    public static IEnumerable<object[]> BadPayloads()
    {
        yield return new object[] { (Action<JsonObject>)(o => o.Remove("epoch")) };
        yield return new object[] { (Action<JsonObject>)(o => o["extra"] = 1) };
        yield return new object[] { (Action<JsonObject>)(o => o["status"] = "DONE") };
        yield return new object[] { (Action<JsonObject>)(o => o.Remove("actualViewUniqueId")) };
        yield return new object[] { (Action<JsonObject>)(o => o["failureCode"] = "STALE") };
        yield return new object[] { (Action<JsonObject>)(o => o["warnings"] = new JsonArray("NOPE")) };
        yield return new object[] { (Action<JsonObject>)(o => o["warnings"] = new JsonArray("ELEMENTS_NOT_FOUND", "ELEMENTS_NOT_FOUND")) };
        yield return new object[] { (Action<JsonObject>)(o => o["missingElementCount"] = -1) };
        yield return new object[] { (Action<JsonObject>)(o => o["selectedUniqueIds"] = new JsonArray("")) };
        yield return new object[] { (Action<JsonObject>)(o => o["workId"] = "nope") };
    }

    [Theory]
    [MemberData(nameof(BadPayloads))]
    public async Task Invalid_payload_is_rejected_and_waiter_stays_pending(Action<JsonObject> mutate)
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var p = Applied(id);
        mutate(p);
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Focus("A", p));
        Assert.False(task.IsCompleted);
        Assert.True(e.Queue.IsBusy("A"));
        await e.Focus("A", Applied(id));
        Assert.Equal(WorkOutcomeKind.Completed, (await task).Kind);
    }

    [Fact]
    public async Task Unknown_work_is_rejected()
    {
        var e = new Env();
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Focus("A", Applied(Guid.NewGuid())));
    }

    [Fact]
    public async Task Foreign_connection_is_rejected_and_waiter_stays_pending()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Focus("B", Applied(id)));
        Assert.False(task.IsCompleted);
        Assert.True(e.Queue.IsBusy("A"));
    }

    [Fact]
    public async Task Capture_work_id_is_rejected_and_does_not_complete_the_capture_waiter()
    {
        var e = new Env();
        var id = e.StartCapture("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Focus("A", Applied(id)));
        Assert.False(task.IsCompleted);
        Assert.True(e.Queue.IsBusy("A"));
    }

    [Fact]
    public async Task Focus_work_id_sent_as_capture_result_does_not_complete_the_focus_waiter()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var p = new JsonObject
        {
            ["workId"] = id.ToString("D"), ["status"] = "CAPTURED", ["documentKey"] = "doc", ["epochStart"] = 7, ["epochEnd"] = 7,
            ["viewUniqueId"] = "view", ["fileName"] = "c.png", ["widthPx"] = 100, ["heightPx"] = 50, ["camera"] = null,
            ["elementUniqueIds"] = new JsonArray("e1"),
        };
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", p));
        Assert.False(task.IsCompleted);
    }

    [Fact]
    public async Task Duplicate_result_is_rejected()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        await e.Focus("A", Applied(id));
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Focus("A", Applied(id)));
        Assert.Equal(WorkOutcomeKind.Completed, (await task).Kind);
    }

    [Fact]
    public async Task Late_result_after_timeout_is_acknowledged_and_dropped()
    {
        var e = new Env();
        var id = e.Start("A");
        Assert.Equal(WorkOutcomeKind.TimedOut, (await e.Waiters.Await(id, TimeSpan.FromMilliseconds(20), CancellationToken.None)).Kind);
        Assert.Empty((JsonObject)(await e.Focus("A", Applied(id)))!);
        Assert.Equal(WorkState.Expired, e.Waiters.StateOf(id));
    }

    [Fact]
    public async Task Late_result_after_timeout_and_queue_release_is_acknowledged_without_effect()
    {
        var e = new Env();
        var id = e.Start("A");
        Assert.Equal(WorkOutcomeKind.TimedOut, (await e.Waiters.Await(id, TimeSpan.FromMilliseconds(20), CancellationToken.None)).Kind);
        e.Queue.Complete(id);
        Assert.Empty((JsonObject)(await e.Focus("A", Applied(id)))!);
        Assert.False(e.Queue.IsBusy("A"));
        Assert.Equal(WorkState.Expired, e.Waiters.StateOf(id));
    }

    [Fact]
    public async Task Concurrent_duplicate_results_get_exactly_one_acknowledgement()
    {
        for (var i = 0; i < 200; i++)
        {
            var e = new Env();
            var id = e.Start("A");
            var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
            using var barrier = new Barrier(2);
            var calls = Enumerable.Range(0, 2).Select(_ => Task.Factory.StartNew(() =>
            {
                barrier.SignalAndWait();
                try { e.Focus("A", Applied(id)).GetAwaiter().GetResult(); return true; }
                catch (InvalidPayloadException) { return false; }
            }, TaskCreationOptions.LongRunning)).ToArray();
            var outcomes = await Task.WhenAll(calls);
            Assert.Equal(1, outcomes.Count(o => o));
            Assert.Equal(WorkOutcomeKind.Completed, (await task).Kind);
        }
    }

    [Fact]
    public async Task Disconnect_completes_pending_focus_waiter_as_adapter_lost()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        AdapterDisconnect.Handle("A", e.Sessions, new AdapterNotifier(), e.Queue, e.Waiters);
        Assert.Equal(WorkOutcomeKind.AdapterLost, (await task).Kind);
        Assert.False(e.Queue.IsBusy("A"));
        Assert.Equal(WorkState.Expired, e.Waiters.StateOf(id));
    }
}
