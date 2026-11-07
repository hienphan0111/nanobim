using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class WorkPollerTests
{
    private sealed class MemoryLog : IAdapterLog
    {
        public ConcurrentQueue<string> Lines { get; } = new();
        public void Write(string level, string eventName, string? detail = null) => Lines.Enqueue($"{level}|{eventName}|{detail}");
        public string All => string.Join("\n", Lines);
    }

    private sealed class Fake : IAdapterRequestChannel, IAdapterLinkSignals
    {
        public readonly List<TaskCompletionSource<JsonObject>> Sent = new();
        public Action? BeforeSend { get; set; }
        public event Action? HelloOk;
        public event Action<string>? NotificationReceived;
        public event Action? PingTick;
        public event Action? SessionEnded;

        public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
        {
            BeforeSend?.Invoke();
            Assert.Equal("adapter.takeWork", method);
            Assert.Empty(payload);
            var tcs = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (Sent) Sent.Add(tcs);
            return tcs.Task;
        }

        public int Count { get { lock (Sent) return Sent.Count; } }
        public void Reply(int i, JsonObject result) { lock (Sent) Sent[i].SetResult(new JsonObject { ["requestId"] = 2, ["ok"] = true, ["result"] = result }); }
        public void Hello() => HelloOk?.Invoke();
        public void Notify(string type) => NotificationReceived?.Invoke(type);
        public void Tick() => PingTick?.Invoke();
        public void Lost() => SessionEnded?.Invoke();
    }

    private sealed class Sink : IWorkSink
    {
        public ConcurrentQueue<WorkItem> Items { get; } = new();
        public void Accept(WorkItem work) => Items.Enqueue(work);
    }

    private readonly Fake _f = new();
    private readonly Sink _sink = new();
    private readonly MemoryLog _log = new();
    private readonly WorkPoller _p;

    public WorkPollerTests() => _p = new WorkPoller(_f, _f, _sink, _log);

    private static JsonObject Empty() => new() { ["work"] = null };

    private static JsonObject GoodScope() => new()
    {
        ["kind"] = "ACTIVE_VIEW",
        ["elementRefs"] = new JsonArray(),
        ["includeLinks"] = false,
        ["scopeHash"] = new string('a', 64),
    };

    private static JsonObject Work(Action<JsonObject>? tweak = null)
    {
        var w = new JsonObject
        {
            ["workId"] = "00000000-0000-4000-8000-0000000000c1",
            ["kind"] = "snapshot.read",
            ["documentKey"] = "K",
            ["epoch"] = 7,
            ["scope"] = GoodScope(),
            ["fields"] = new JsonArray("p1"),
            ["limits"] = new JsonObject { ["maxElements"] = 10000, ["maxBytes"] = 33554432 },
        };
        tweak?.Invoke(w);
        return new JsonObject { ["work"] = w };
    }

    private static async Task Until(Func<bool> cond)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (!cond())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException();
            await Task.Delay(5);
        }
    }

    private static Task Settle() => Task.Delay(100);

    [Fact]
    public async Task Hello_takes_work_once_and_hands_the_dto_to_the_sink()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, Work());
        await Until(() => _sink.Items.Count == 1);
        var w = _sink.Items.Single();
        Assert.Equal(Guid.Parse("00000000-0000-4000-8000-0000000000c1"), w.WorkId);
        Assert.Equal("K", w.DocumentKey);
        Assert.Equal(7, w.Epoch);
        Assert.Equal(new[] { "p1" }, w.Fields);
        Assert.Equal("ACTIVE_VIEW", (string)w.Scope["kind"]!);
        Assert.Equal(10000, w.MaxElements);
        await Settle();
        Assert.Equal(1, _f.Count);
    }

    [Fact]
    public async Task WorkAvailable_triggers_one_take_and_unknown_types_do_not()
    {
        _f.Notify("something.else");
        await Settle();
        Assert.Equal(0, _f.Count);
        _f.Notify("adapter.workAvailable");
        await Until(() => _f.Count == 1);
        _f.Reply(0, Empty());
        await Settle();
        Assert.Equal(1, _f.Count);
        Assert.Empty(_sink.Items);
    }

    [Fact]
    public async Task A_burst_while_one_take_is_in_flight_adds_at_most_one()
    {
        _f.Notify("adapter.workAvailable");
        await Until(() => _f.Count == 1);
        _f.Notify("adapter.workAvailable");
        _f.Notify("adapter.workAvailable");
        _f.Notify("adapter.workAvailable");
        await Settle();
        Assert.Equal(1, _f.Count);
        _f.Reply(0, Empty());
        await Until(() => _f.Count == 2);
        _f.Reply(1, Empty());
        await Settle();
        Assert.Equal(2, _f.Count);
    }

    [Fact]
    public async Task A_lost_notification_is_covered_by_the_next_ping_tick()
    {
        await Settle();
        Assert.Equal(0, _f.Count);
        _f.Tick();
        await Until(() => _f.Count == 1);
        _f.Reply(0, Work());
        await Until(() => _sink.Items.Count == 1);
    }

    [Fact]
    public async Task No_take_while_a_job_runs_and_one_right_after_it_finishes()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, Work());
        await Until(() => _sink.Items.Count == 1);
        _f.Notify("adapter.workAvailable");
        _f.Tick();
        _f.Hello();
        await Settle();
        Assert.Equal(1, _f.Count);
        _p.JobFinished(_sink.Items.Single().WorkId, _sink.Items.Single().Generation);
        await Until(() => _f.Count == 2);
    }

    [Fact]
    public async Task Session_loss_resets_the_in_job_flag()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, Work());
        await Until(() => _sink.Items.Count == 1);
        _f.Lost();
        _f.Hello();
        await Until(() => _f.Count == 2);
    }

    [Fact]
    public async Task A_failed_take_is_logged_by_type_and_the_next_trigger_retries()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Sent[0].SetException(new IOException("secret-detail"));
        await Until(() => _log.Lines.Any());
        Assert.DoesNotContain("secret-detail", _log.All);
        _f.Tick();
        await Until(() => _f.Count == 2);
    }

    [Theory]
    [InlineData("noresult")]
    [InlineData("extra")]
    [InlineData("badid")]
    [InlineData("compactid")]
    [InlineData("bracedid")]
    [InlineData("paddedid")]
    [InlineData("badkind")]
    [InlineData("nofields")]
    [InlineData("badlimit")]
    [InlineData("negepoch")]
    [InlineData("emptyscope")]
    [InlineData("scopekind")]
    [InlineData("scopeextra")]
    [InlineData("scoperef")]
    [InlineData("scopehash")]
    [InlineData("scopelinks")]
    public async Task A_malformed_reply_is_ignored_and_logged_without_values(string mode)
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        var reply = mode switch
        {
            "noresult" => new JsonObject { ["nope"] = 1 },
            "extra" => Work(w => w["surprise"] = "LEAKY-VALUE"),
            "badid" => Work(w => w["workId"] = "LEAKY-VALUE"),
            "compactid" => Work(w => w["workId"] = "000000000000400080000000000000c1"),
            "bracedid" => Work(w => w["workId"] = "{00000000-0000-4000-8000-0000000000c1}"),
            "paddedid" => Work(w => w["workId"] = " 00000000-0000-4000-8000-0000000000c1 "),
            "badkind" => Work(w => w["kind"] = "LEAKY-VALUE"),
            "nofields" => Work(w => w["fields"] = new JsonArray()),
            "badlimit" => Work(w => w["limits"] = new JsonObject { ["maxElements"] = 5, ["maxBytes"] = 33554432 }),
            "emptyscope" => Work(w => w["scope"] = new JsonObject()),
            "scopekind" => Work(w => w["scope"]!["kind"] = "LEAKY-VALUE"),
            "scopeextra" => Work(w => w["scope"]!["LEAKY-VALUE"] = 1),
            "scoperef" => Work(w => w["scope"]!["elementRefs"] = new JsonArray("")),
            "scopehash" => Work(w => w["scope"]!["scopeHash"] = "LEAKY-VALUE"),
            "scopelinks" => Work(w => w["scope"]!["includeLinks"] = "LEAKY-VALUE"),
            _ => Work(w => w["epoch"] = -1),
        };
        _f.Reply(0, reply);
        await Until(() => _log.Lines.Any());
        Assert.Empty(_sink.Items);
        Assert.DoesNotContain("LEAKY-VALUE", _log.All);
        Assert.Contains("work.malformed", _log.All);
        _f.Tick();
        await Until(() => _f.Count == 2);
    }

    private static JsonObject CaptureWork(Action<JsonObject>? tweak = null)
    {
        var w = new JsonObject
        {
            ["workId"] = "00000000-0000-4000-8000-0000000000c2",
            ["kind"] = "viewpoint.capture",
            ["documentKey"] = "K",
            ["epoch"] = 3,
            ["viewUniqueId"] = "V",
            ["elementRefs"] = null,
            ["outputDirectory"] = @"C:\x\out",
            ["limits"] = new JsonObject { ["maxPixels"] = 2048, ["maxBytes"] = 8388608, ["maxElementRefs"] = 1000 },
        };
        tweak?.Invoke(w);
        return new JsonObject { ["work"] = w };
    }

    [Fact]
    public async Task A_capture_item_is_parsed_into_a_CaptureWorkItem()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, CaptureWork(w => w["elementRefs"] = new JsonArray("a", "b")));
        await Until(() => _sink.Items.Count == 1);
        var c = Assert.IsType<CaptureWorkItem>(_sink.Items.Single());
        Assert.Equal("K", c.DocumentKey);
        Assert.Equal(3, c.Epoch);
        Assert.Equal("V", c.ViewUniqueId);
        Assert.Equal(new[] { "a", "b" }, c.ElementRefs);
        Assert.Equal(@"C:\x\out", c.OutputDirectory);
    }

    [Theory]
    [InlineData(@"C:\x\captures", true)]
    [InlineData(@"\\srv\share\c", true)]
    [InlineData(@"\captures", false)]
    [InlineData("C:captures", false)]
    [InlineData(@"\\?\C:\x", false)]
    [InlineData(@"\\.\C:\x", false)]
    [InlineData(@"\\", false)]
    [InlineData(@"\\srv", false)]
    [InlineData(@"\\srv\", false)]
    [InlineData(@"C:\x\..\y", false)]
    [InlineData("captures", false)]
    [InlineData("/tmp/out", false)]
    [InlineData("C:\\x\\a|b", false)]
    [InlineData(@"C:\x/../y", false)]
    [InlineData(@"\\srv\share/../other", false)]
    [InlineData(@"C:\x\.. \y", false)]
    [InlineData(@"C:\x\..\", false)]
    [InlineData(@"\\srv\..", false)]
    [InlineData("C:\\x\\a\tb", false)]
    [InlineData(@"C:\x\a:b", false)]
    public async Task The_output_directory_must_be_fully_qualified(string dir, bool accepted)
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, CaptureWork(w => w["outputDirectory"] = dir));
        if (accepted)
        {
            await Until(() => _sink.Items.Count == 1);
            Assert.Equal(dir, ((CaptureWorkItem)_sink.Items.Single()).OutputDirectory);
        }
        else
        {
            await Until(() => _log.Lines.Any());
            Assert.Empty(_sink.Items);
        }
    }

    [Fact]
    public async Task A_capture_item_with_null_refs_means_the_selection()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, CaptureWork());
        await Until(() => _sink.Items.Count == 1);
        Assert.Null(((CaptureWorkItem)_sink.Items.Single()).ElementRefs);
    }

    [Theory]
    [InlineData("relative")]
    [InlineData("norefs")]
    [InlineData("refstype")]
    [InlineData("refitem")]
    [InlineData("toomany")]
    [InlineData("badlimit")]
    [InlineData("extralimit")]
    [InlineData("noview")]
    [InlineData("extra")]
    [InlineData("negepoch")]
    [InlineData("emptydir")]
    public async Task A_malformed_capture_item_is_ignored_and_logged_without_values(string mode)
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        var reply = mode switch
        {
            "relative" => CaptureWork(w => w["outputDirectory"] = "LEAKY-VALUE/out"),
            "norefs" => CaptureWork(w => w.Remove("elementRefs")),
            "refstype" => CaptureWork(w => w["elementRefs"] = "LEAKY-VALUE"),
            "refitem" => CaptureWork(w => w["elementRefs"] = new JsonArray(1)),
            "toomany" => CaptureWork(w => w["elementRefs"] = new JsonArray(Enumerable.Range(0, 1001).Select(i => (JsonNode?)JsonValue.Create("e" + i)).ToArray())),
            "badlimit" => CaptureWork(w => w["limits"]!["maxPixels"] = 4096),
            "extralimit" => CaptureWork(w => w["limits"]!["LEAKY-VALUE"] = 1),
            "noview" => CaptureWork(w => w.Remove("viewUniqueId")),
            "extra" => CaptureWork(w => w["LEAKY-VALUE"] = 1),
            "emptydir" => CaptureWork(w => w["outputDirectory"] = ""),
            _ => CaptureWork(w => w["epoch"] = -1),
        };
        _f.Reply(0, reply);
        await Until(() => _log.Lines.Any());
        Assert.Empty(_sink.Items);
        Assert.DoesNotContain("LEAKY-VALUE", _log.All);
        Assert.Contains("work.malformed", _log.All);
    }

    private static JsonObject FocusWork(Action<JsonObject>? tweak = null)
    {
        var w = new JsonObject
        {
            ["workId"] = "00000000-0000-4000-8000-0000000000f1",
            ["kind"] = "viewpoint.focus",
            ["documentKey"] = "K",
            ["epoch"] = 3,
            ["viewUniqueId"] = "V",
            ["elementUniqueIds"] = new JsonArray("a", "b"),
            ["hasCamera"] = true,
        };
        tweak?.Invoke(w);
        return new JsonObject { ["work"] = w };
    }

    [Fact]
    public async Task A_focus_item_is_parsed_into_a_FocusWorkItem()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, FocusWork());
        await Until(() => _sink.Items.Count == 1);
        var c = Assert.IsType<FocusWorkItem>(_sink.Items.Single());
        Assert.Equal("K", c.DocumentKey);
        Assert.Equal(3, c.Epoch);
        Assert.Equal("V", c.ViewUniqueId);
        Assert.Equal(new[] { "a", "b" }, c.ElementUniqueIds);
        Assert.True(c.HasCamera);
    }

    [Fact]
    public async Task A_focus_item_may_have_no_elements()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, FocusWork(w => w["elementUniqueIds"] = new JsonArray()));
        await Until(() => _sink.Items.Count == 1);
        Assert.Empty(Assert.IsType<FocusWorkItem>(_sink.Items.Single()).ElementUniqueIds);
    }

    [Theory]
    [InlineData("toomany")]
    [InlineData("emptyid")]
    [InlineData("emptyview")]
    [InlineData("camerastring")]
    [InlineData("extra")]
    [InlineData("noids")]
    [InlineData("idtype")]
    [InlineData("negepoch")]
    public async Task A_malformed_focus_item_is_ignored_and_logged_without_values(string mode)
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        var reply = mode switch
        {
            "toomany" => FocusWork(w => w["elementUniqueIds"] = new JsonArray(Enumerable.Range(0, 1001).Select(i => (JsonNode?)JsonValue.Create("e" + i)).ToArray())),
            "emptyid" => FocusWork(w => w["elementUniqueIds"] = new JsonArray("a", "")),
            "emptyview" => FocusWork(w => w["viewUniqueId"] = ""),
            "camerastring" => FocusWork(w => w["hasCamera"] = "LEAKY-VALUE"),
            "extra" => FocusWork(w => w["LEAKY-VALUE"] = 1),
            "noids" => FocusWork(w => w.Remove("elementUniqueIds")),
            "idtype" => FocusWork(w => w["elementUniqueIds"] = new JsonArray(1)),
            _ => FocusWork(w => w["epoch"] = -1),
        };
        _f.Reply(0, reply);
        await Until(() => _log.Lines.Any());
        Assert.Empty(_sink.Items);
        Assert.DoesNotContain("LEAKY-VALUE", _log.All);
        Assert.Contains("work.malformed", _log.All);
    }

    [Fact]
    public async Task A_reply_that_outlives_its_session_is_dropped()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Lost();
        _f.Reply(0, Work());
        await Settle();
        Assert.Empty(_sink.Items);
        _f.Hello();
        await Until(() => _f.Count == 2);
        _f.Reply(1, Work());
        await Until(() => _sink.Items.Count == 1);
    }

    [Fact]
    public async Task Reconnecting_during_request_enqueue_does_not_discard_new_session_work()
    {
        using var sending = new ManualResetEventSlim();
        using var resumeSend = new ManualResetEventSlim();
        var reconnected = 0;
        var firstRequestUsesNewSession = false;
        _f.BeforeSend = () =>
        {
            _f.BeforeSend = null;
            sending.Set();
            Assert.True(resumeSend.Wait(TimeSpan.FromSeconds(5)));
            firstRequestUsesNewSession = Volatile.Read(ref reconnected) == 1;
        };
        _f.Hello();
        await Until(() => sending.IsSet);
        var ending = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var reconnect = Task.Run(() =>
        {
            ending.SetResult(true);
            _f.Lost();
            Volatile.Write(ref reconnected, 1);
            _f.Hello();
        });
        try
        {
            await ending.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await Settle();
        }
        finally
        {
            resumeSend.Set();
        }
        await reconnect.WaitAsync(TimeSpan.FromSeconds(5));
        await Until(() => _f.Count == 1);
        // takeWork dequeues once: only the first request bound to the new session gets its work.
        _f.Reply(0, firstRequestUsesNewSession ? Work() : Empty());
        await Until(() => _f.Count == 2);
        _f.Reply(1, firstRequestUsesNewSession ? Empty() : Work());
        await Until(() => _sink.Items.Count == 1);
        Assert.Equal(1, _sink.Items.Single().Generation);
    }

    [Fact]
    public async Task A_late_completion_of_an_abandoned_job_does_not_free_the_current_one()
    {
        _f.Hello();
        await Until(() => _f.Count == 1);
        _f.Reply(0, Work());
        await Until(() => _sink.Items.Count == 1);
        var a = _sink.Items.Single();
        _f.Lost();
        _f.Hello();
        await Until(() => _f.Count == 2);
        _f.Reply(1, Work(w => w["workId"] = "00000000-0000-4000-8000-0000000000c2"));
        await Until(() => _sink.Items.Count == 2);
        var b = _sink.Items.Last();
        _p.JobFinished(a.WorkId, a.Generation);
        _p.JobFinished(a.WorkId, b.Generation);
        _f.Tick();
        await Settle();
        Assert.Equal(2, _f.Count);
        _p.JobFinished(b.WorkId, b.Generation);
        await Until(() => _f.Count == 3);
    }
}
