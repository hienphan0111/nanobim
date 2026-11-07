using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Work;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class AdapterCaptureResultMethodTests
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
            var sessions = Sessions;
            sessions.TryAdd("A", S(1));
            sessions.TryAdd("B", S(2));
            AdapterTakeWorkMethod.Register(Methods, sessions, Queue);
            AdapterCaptureResultMethod.Register(Methods, sessions, Queue, Waiters);
        }

        public Guid Start(string conn)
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
    }

    private static JsonObject Captured(Guid id) => new()
    {
        ["workId"] = id.ToString("D"), ["status"] = "CAPTURED", ["documentKey"] = "doc", ["epochStart"] = 7, ["epochEnd"] = 7,
        ["viewUniqueId"] = "view", ["fileName"] = "c.png", ["widthPx"] = 100, ["heightPx"] = 50, ["camera"] = null,
        ["elementUniqueIds"] = new JsonArray("e1"),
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
    public async Task TakeWork_hands_out_a_capture_item_that_matches_the_contract()
    {
        var e = new Env();
        e.Start("A");
        var r = await e.Call(AdapterTakeWorkMethod.Name, "A", new JsonObject());
        Assert.Equal("viewpoint.capture", r!["work"]!["kind"]!.GetValue<string>());
        AssertSchema("addin-channel-work.json", r);
        Assert.False(e.Queue.TryEnqueue("A", Tests.Work.AdapterWorkQueueTests.Item()));
    }

    [Fact]
    public async Task Owner_result_completes_waiter_and_queue_item_and_duplicate_is_rejected()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var payload = Captured(id);
        AssertSchema("addin-channel-capture-result.json", payload);
        Assert.Empty(((JsonObject)(await e.Call(AdapterCaptureResultMethod.Name, "A", payload))!));
        var o = await task;
        Assert.Equal(WorkOutcomeKind.Completed, o.Kind);
        Assert.Equal("c.png", o.Result!.FileName);
        Assert.Equal(7, o.Result.EpochEnd);
        Assert.False(e.Queue.IsBusy("A"));
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", Captured(id)));
    }

    [Fact]
    public async Task Failed_result_with_failure_code_is_parsed()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        var p = new JsonObject
        {
            ["workId"] = id.ToString("D"), ["status"] = "FAILED", ["failureCode"] = "STALE", ["documentKey"] = "doc", ["epochStart"] = 7,
            ["epochEnd"] = 8, ["viewUniqueId"] = "view", ["elementUniqueIds"] = new JsonArray(),
        };
        AssertSchema("addin-channel-capture-result.json", p);
        await e.Call(AdapterCaptureResultMethod.Name, "A", p);
        var r = (await task).Result!;
        Assert.False(r.Captured);
        Assert.Equal("STALE", r.FailureCode);
    }

    [Fact]
    public async Task Foreign_connection_gets_invalid_request_and_waiter_stays_pending()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "B", Captured(id)));
        Assert.False(task.IsCompleted);
        Assert.True(e.Queue.IsBusy("A"));
        await e.Call(AdapterCaptureResultMethod.Name, "A", Captured(id));
        Assert.Equal(WorkOutcomeKind.Completed, (await task).Kind);
    }

    [Fact]
    public async Task Late_result_after_timeout_and_queue_release_is_acknowledged_without_effect()
    {
        var e = new Env();
        var id = e.Start("A");
        Assert.Equal(WorkOutcomeKind.TimedOut, (await e.Waiters.Await(id, TimeSpan.FromMilliseconds(20), CancellationToken.None)).Kind);
        e.Queue.Complete(id); // the caller releases the slot, as CaptureMethods does
        Assert.Empty(((JsonObject)(await e.Call(AdapterCaptureResultMethod.Name, "A", Captured(id)))!));
        Assert.False(e.Queue.IsBusy("A"));
        Assert.Equal(WorkState.Expired, e.Waiters.StateOf(id));
    }

    [Fact]
    public async Task Unknown_work_is_rejected()
    {
        var e = new Env();
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", Captured(Guid.NewGuid())));
    }

    [Fact]
    public async Task Capture_result_cannot_complete_snapshot_work()
    {
        var e = new Env();
        var snapshot = Tests.Work.AdapterWorkQueueTests.Item();
        Assert.True(e.Queue.TryEnqueue("A", snapshot));
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", Captured(snapshot.WorkId)));
        Assert.True(e.Queue.IsBusy("A"));
        Assert.Same(snapshot, e.Queue.TryTake("A"));
    }

    [Fact]
    public async Task Disconnect_fails_the_pending_waiter_with_adapter_lost()
    {
        var e = new Env();
        var id = e.Start("A");
        var task = e.Waiters.Await(id, TimeSpan.FromSeconds(5), CancellationToken.None);
        AdapterDisconnect.Handle("A", e.Sessions, new AdapterNotifier(), e.Queue, e.Waiters);
        Assert.Equal(WorkOutcomeKind.AdapterLost, (await task).Kind);
        Assert.False(e.Queue.IsBusy("A"));
        Assert.False(e.Sessions.TryGetSessionId("A", out _));
    }

    private static readonly (string Name, Action<JsonObject> Mutate)[] Cases =
    {
        ("no fileName", o => o.Remove("fileName")),
        ("no widthPx", o => o.Remove("widthPx")),
        ("failureCode on CAPTURED", o => o["failureCode"] = "STALE"),
        ("bad status", o => o["status"] = "DONE"),
        ("extra prop", o => o["extra"] = 1),
        ("zero width", o => o["widthPx"] = 0),
        ("negative epoch", o => o["epochStart"] = -1),
        ("bad workId", o => o["workId"] = "nope"),
        ("bad camera", o => o["camera"] = new JsonObject()),
        ("ids not array", o => o["elementUniqueIds"] = "x"),
        ("empty documentKey", o => o["documentKey"] = ""),
    };

    public static IEnumerable<object[]> Malformed() => Cases.Select((c, i) => new object[] { i, c.Name });

    [Theory]
    [MemberData(nameof(Malformed))]
    public async Task Malformed_payload_is_invalid_request(int index, string name)
    {
        Assert.NotEmpty(name);
        var e = new Env();
        var id = e.Start("A");
        var p = Captured(id);
        Cases[index].Mutate(p);
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", p));
        Assert.True(e.Queue.IsBusy("A"));
    }

    [Fact]
    public async Task Non_object_payload_and_unknown_connection_are_invalid()
    {
        var e = new Env();
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "A", null));
        await Assert.ThrowsAsync<InvalidPayloadException>(() => e.Call(AdapterCaptureResultMethod.Name, "Z", Captured(Guid.NewGuid())));
    }
}
