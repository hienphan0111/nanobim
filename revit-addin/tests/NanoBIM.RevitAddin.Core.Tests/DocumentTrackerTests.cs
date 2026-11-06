using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Json.Schema;
using Microsoft.Extensions.Time.Testing;
using NanoBIM.RevitAddin.Core.Documents;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class DocumentTrackerTests : IDisposable
{
    private const string KeySentinel = "KEYSENTINEL";
    private const string TitleSentinel = "TITLESENTINEL";
    private static readonly TimeSpan Debounce = TimeSpan.FromMilliseconds(250);
    private static readonly JsonSchema Schema = JsonSchema.FromText(File.ReadAllText(FindSchema()));

    private readonly FakeTimeProvider _time = new();
    private readonly FakeChannel _channel = new();
    private readonly MemoryLog _log = new();
    private readonly DocumentTracker _tracker;

    public DocumentTrackerTests()
    {
        _tracker = new DocumentTracker(_channel, Guid.NewGuid(), _time, _log);
    }

    // Every payload the tracker sent, in every test, must satisfy the contract and the tracker's invariants.
    public void Dispose()
    {
        _tracker.Dispose();
        lock (_channel.Sent)
        {
            Assert.All(_channel.Methods, m => Assert.Equal(DocumentTracker.Method, m));
            Assert.All(_channel.Sent, s => AssertValid(s.Payload));
        }
    }

    private sealed class MemoryLog : IAdapterLog
    {
        public ConcurrentQueue<string> Lines { get; } = new();
        public void Write(string level, string eventName, string? detail = null) => Lines.Enqueue($"{level}|{eventName}|{detail}");
        public string All => string.Join("\n", Lines);
    }

    private sealed class FakeChannel : IAdapterRequestChannel
    {
        public List<(JsonObject Payload, TaskCompletionSource<JsonObject> Reply)> Sent { get; } = new();
        public List<string> Methods { get; } = new();
        public bool Manual { get; set; }
        public event Action? HelloOk;

        public Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default)
        {
            // Recorded rather than asserted here: the tracker treats a throw as a send failure and would hide it.
            var tcs = new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (Sent)
            {
                Methods.Add(method);
                Sent.Add(((JsonObject)payload.DeepClone(), tcs));
            }
            if (!Manual) tcs.SetResult(new JsonObject());
            return tcs.Task;
        }

        public int Count { get { lock (Sent) return Sent.Count; } }
        public JsonObject Last { get { lock (Sent) return Sent[^1].Payload; } }
        public void Hello() => HelloOk?.Invoke();
    }

    private static string FindSchema()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var p = Path.Combine(dir.FullName, "docs", "prd", "contracts", "schemas", "addin-channel-documents.json");
            if (File.Exists(p)) return p;
            dir = dir.Parent;
        }
        throw new FileNotFoundException("addin-channel-documents.json");
    }

    private static DocumentFacts Central(Guid g, string title = "Model") => new()
    {
        IsWorkshared = true,
        WorksharingCentralGuid = g,
        Title = title,
    };

    private static async Task Until(Func<bool> cond)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (!cond())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException("condition not met");
            await Task.Delay(5);
        }
    }

    private static Task Settle() => Task.Delay(100);

    private static void AssertValid(JsonObject payload)
    {
        Assert.True(Schema.Evaluate(payload, new EvaluationOptions { OutputFormat = OutputFormat.List }).IsValid);
        var docs = (JsonArray)payload["documents"]!;
        Assert.True(docs.Count(d => (bool)d!["active"]!) <= 1);
        Assert.Equal(docs.Count, docs.Select(d => (string)d!["documentKey"]!).Distinct().Count());
    }

    private static JsonObject Doc(JsonObject payload, int index) => (JsonObject)((JsonArray)payload["documents"]!)[index]!;

    [Fact]
    public async Task Ten_changes_within_debounce_send_once_with_latest_list()
    {
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        for (var i = 1; i <= 10; i++)
        {
            _tracker.Upsert(i, Central(Guid.NewGuid()));
            _time.Advance(TimeSpan.FromMilliseconds(20));
        }
        await Settle();
        Assert.Equal(1, _channel.Count);
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        await Settle();
        Assert.Equal(2, _channel.Count);
        Assert.Equal(10, ((JsonArray)_channel.Last["documents"]!).Count);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Hello_sends_the_list_without_waiting_for_debounce_and_again_on_reconnect()
    {
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        Assert.Single((JsonArray)_channel.Last["documents"]!);
        _channel.Hello();
        await Until(() => _channel.Count == 2);
        Assert.Single((JsonArray)_channel.Last["documents"]!);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Changes_before_hello_are_not_sent_until_hello()
    {
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _time.Advance(Debounce);
        await Settle();
        Assert.Equal(0, _channel.Count);
    }

    [Fact]
    public async Task Slow_reply_collapses_further_changes_into_one_follow_up()
    {
        _channel.Manual = true;
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        for (var i = 1; i <= 3; i++)
        {
            _tracker.Upsert(i, Central(Guid.NewGuid()));
            _time.Advance(Debounce);
        }
        await Settle();
        Assert.Equal(1, _channel.Count);
        _channel.Sent[0].Reply.SetResult(new JsonObject());
        await Until(() => _channel.Count == 2);
        await Settle();
        Assert.Equal(2, _channel.Count);
        Assert.Equal(3, ((JsonArray)_channel.Last["documents"]!).Count);
        _channel.Sent[1].Reply.SetResult(new JsonObject());
        await Settle();
        Assert.Equal(2, _channel.Count);
    }

    [Fact]
    public async Task Send_failure_waits_for_next_hello_then_resends()
    {
        _channel.Manual = true;
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        _channel.Sent[0].Reply.SetException(new TimeoutException());
        await Settle();
        _tracker.MarkChanged(1);
        _time.Advance(Debounce);
        await Settle();
        Assert.Equal(1, _channel.Count);
        Assert.Contains("documents.send_failed|TimeoutException", _log.All);
        _channel.Hello();
        await Until(() => _channel.Count == 2);
        Assert.Equal(1, (long)Doc(_channel.Last, 0)["epoch"]!);
    }

    [Fact]
    public async Task Stale_failure_from_old_session_is_ignored_after_new_hello()
    {
        _channel.Manual = true;
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        _channel.Hello();
        await Until(() => _channel.Count == 2);
        _channel.Sent[0].Reply.SetException(new IOException());
        await Settle();
        _channel.Sent[1].Reply.SetResult(new JsonObject());
        _tracker.MarkChanged(1);
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 3);
    }

    [Fact]
    public async Task Seventy_documents_send_64_including_active_and_log_only_the_count()
    {
        for (var i = 1; i <= 70; i++)
        {
            _tracker.Upsert(i, Central(Guid.NewGuid(), TitleSentinel + i));
        }
        _tracker.SetActive(1);
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        var docs = (JsonArray)_channel.Last["documents"]!;
        Assert.Equal(64, docs.Count);
        Assert.Single(docs, d => (bool)d!["active"]!);
        var expected = new[] { 1 }.Concat(Enumerable.Range(8, 63)).Select(i => TitleSentinel + i).OrderBy(n => n, StringComparer.Ordinal);
        Assert.Equal(expected, docs.Select(d => (string)d!["displayName"]!).OrderBy(n => n, StringComparer.Ordinal));
        Assert.Contains("documents.capped|70", _log.All, StringComparison.Ordinal);
        Assert.DoesNotContain(TitleSentinel, _log.All, StringComparison.Ordinal);
        Assert.DoesNotContain("central:", _log.All, StringComparison.Ordinal);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Epoch_increments_and_resets_after_remove_and_readd_with_single_active()
    {
        var g = Guid.NewGuid();
        _tracker.Upsert(1, Central(g));
        _tracker.Upsert(2, Central(Guid.NewGuid()));
        _tracker.SetActive(1);
        _tracker.SetActive(2);
        _tracker.MarkChanged(1);
        _tracker.MarkChanged(1);
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        Assert.Equal(2, (long)Doc(_channel.Last, 0)["epoch"]!);
        Assert.False((bool)Doc(_channel.Last, 0)["active"]!);
        Assert.True((bool)Doc(_channel.Last, 1)["active"]!);

        _tracker.Remove(2);
        _tracker.Remove(1);
        _tracker.Upsert(1, Central(g));
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        var docs = (JsonArray)_channel.Last["documents"]!;
        Assert.Single(docs);
        Assert.Equal(0, (long)Doc(_channel.Last, 0)["epoch"]!);
        Assert.False((bool)Doc(_channel.Last, 0)["active"]!);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Excluded_documents_are_ignored()
    {
        _tracker.Upsert(1, new DocumentFacts { IsFamilyDocument = true, Title = "fam" });
        _tracker.Upsert(2, new DocumentFacts { IsLinked = true, Title = "link" });
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        Assert.Empty((JsonArray)_channel.Last["documents"]!);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Duplicate_keys_keep_the_most_recently_changed_and_log_a_count()
    {
        var facts = new DocumentFacts { PathName = "C:/x.rvt", ProjectInformationUniqueId = KeySentinel, Title = TitleSentinel };
        _tracker.Upsert(1, facts);
        _tracker.Upsert(2, facts with { Title = "copy" });
        _tracker.MarkChanged(1);
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        var docs = (JsonArray)_channel.Last["documents"]!;
        Assert.Single(docs);
        Assert.Equal(TitleSentinel, (string)Doc(_channel.Last, 0)["displayName"]!);
        Assert.Contains("documents.duplicate_keys|1", _log.All, StringComparison.Ordinal);
        Assert.DoesNotContain(KeySentinel, _log.All, StringComparison.Ordinal);
        Assert.DoesNotContain(TitleSentinel, _log.All, StringComparison.Ordinal);
        AssertValid(_channel.Last);
    }

    [Fact]
    public async Task Session_only_key_is_stable_across_upserts()
    {
        _tracker.Upsert(1, new DocumentFacts { Title = "a" });
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        var key = (string)Doc(_channel.Last, 0)["documentKey"]!;
        _tracker.Upsert(1, new DocumentFacts { Title = "b" });
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        Assert.Equal(key, (string)Doc(_channel.Last, 0)["documentKey"]!);
    }

    [Fact]
    public void GetHandle_returns_the_most_recently_changed_handle_for_a_key_and_null_once_closed()
    {
        var g = Guid.NewGuid();
        var key = $"central:{g}";
        Assert.Null(_tracker.GetHandle(key));

        _tracker.Upsert(1, Central(g));
        _tracker.Upsert(2, Central(g));
        Assert.Equal(2, _tracker.GetHandle(key));

        _tracker.MarkChanged(1);
        Assert.Equal(1, _tracker.GetHandle(key));

        _tracker.Remove(1);
        Assert.Equal(2, _tracker.GetHandle(key));
        _tracker.Remove(2);
        Assert.Null(_tracker.GetHandle(key));
        Assert.Null(_tracker.GetHandle("central:unknown"));
    }

    private static ActiveViewFacts View(string id, string type = "ThreeD", bool template = false) => new(id, "name-" + id, type, template);

    private static JsonObject? ViewOf(JsonObject payload, int index) => Doc(payload, index)["activeView"] as JsonObject;

    [Fact]
    public async Task SetActiveView_reports_activeView_for_the_active_document_only()
    {
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _tracker.Upsert(2, Central(Guid.NewGuid()));
        _tracker.SetActiveView(1, View("v1"));
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        var v = ViewOf(_channel.Last, 0);
        Assert.NotNull(v);
        Assert.Equal("v1", (string)v!["uniqueId"]!);
        Assert.Equal("name-v1", (string)v["name"]!);
        Assert.Equal("ThreeD", (string)v["viewType"]!);
        Assert.Null(ViewOf(_channel.Last, 1));
    }

    [Theory]
    [InlineData("Schedule", false)]
    [InlineData("FloorPlan", true)]
    public async Task Non_capturable_views_give_no_activeView(string type, bool template)
    {
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _tracker.SetActiveView(1, View("v", type, template));
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        Assert.True((bool)Doc(_channel.Last, 0)["active"]!);
        Assert.Null(ViewOf(_channel.Last, 0));
    }

    [Fact]
    public async Task Activating_another_document_clears_the_view_of_the_first()
    {
        var g1 = Guid.NewGuid();
        _tracker.Upsert(1, Central(g1));
        _tracker.Upsert(2, Central(Guid.NewGuid()));
        _tracker.SetActiveView(1, View("v1"));
        Assert.NotNull(_tracker.GetActiveView($"central:{g1}"));
        _tracker.SetActive(2);
        Assert.Null(_tracker.GetActiveView($"central:{g1}"));
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        Assert.Null(ViewOf(_channel.Last, 0));
        Assert.Null(ViewOf(_channel.Last, 1));
    }

    [Fact]
    public void Remove_drops_the_view_and_unknown_key_is_null()
    {
        var g = Guid.NewGuid();
        var key = $"central:{g}";
        _tracker.Upsert(1, Central(g));
        _tracker.SetActiveView(1, View("v1"));
        Assert.Equal("v1", _tracker.GetActiveView(key)!.UniqueId);
        _tracker.Remove(1);
        Assert.Null(_tracker.GetActiveView(key));
        Assert.Null(_tracker.GetActiveView("central:unknown"));
    }

    [Fact]
    public async Task Two_SetActiveView_calls_in_the_window_push_once_with_the_latest()
    {
        _channel.Hello();
        await Until(() => _channel.Count == 1);
        _tracker.Upsert(1, Central(Guid.NewGuid()));
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 2);
        _tracker.SetActiveView(1, View("a"));
        _time.Advance(TimeSpan.FromMilliseconds(20));
        _tracker.SetActiveView(1, View("b", "Section"));
        await Settle();
        Assert.Equal(2, _channel.Count);
        _time.Advance(Debounce);
        await Until(() => _channel.Count == 3);
        await Settle();
        Assert.Equal(3, _channel.Count);
        Assert.Equal("b", (string)ViewOf(_channel.Last, 0)!["uniqueId"]!);
    }
}
