extern alias agent;

using System.IO.Pipes;
using System.Text.Json.Nodes;
using Json.Schema;
using agent::NanoBIM.Agent.Channel;
using agent::NanoBIM.Agent.Credentials;
using agent::NanoBIM.Agent.Handshake;
using agent::NanoBIM.Agent.Logging;
using agent::NanoBIM.Agent.Methods;
using agent::NanoBIM.Agent.Pipes;
using agent::NanoBIM.Agent.Snapshots;
using agent::NanoBIM.Agent.Work;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;
using AgentFrameCodec = agent::NanoBIM.Agent.Channel.FrameCodec;
using AgentPipeNames = agent::NanoBIM.Agent.Identity.PipeNames;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>
/// startSnapshot to SNAPSHOT_STALE across the real agent pipes: Core AdapterLink + DocumentTracker + WorkPoller +
/// RevitWorkQueue + SnapshotJob over a fake reader, driven only through desktop-pipe requests. These use real
/// named-pipe streams like AgentEndToEndTests, which carries no platform attribute, so these are plain facts too.
/// </summary>
public class SnapshotEndToEndTests
{
    private const string Project = "11111111-1111-4111-8111-111111111111";
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    private const string BindingId = "33333333-3333-4333-8333-333333333333";
    private const string Field = "builtin:ALL_MODEL_MARK";
    private const int Total = 450;
    private static readonly string AgentHash = new('b', 64);
    private static readonly string AdapterHash = new('c', 64);
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class NullLog : IAdapterLog
    {
        public void Write(string level, string name, string? detail) { }
    }

    /// <summary>450 elements; Read blocks at <see cref="GateAt"/> until released, so the test controls "mid-read".</summary>
    private sealed class GatedReader : ISnapshotReader
    {
        public int GateAt = -1;
        public readonly ManualResetEventSlim Reached = new(false);
        public readonly ManualResetEventSlim Release = new(false);
        public string DocumentKey = "";

        public bool IsKnownBuiltin(string name) => name == "ALL_MODEL_MARK";

        public ResolveResult Resolve(JsonObject scope, string documentKey) =>
            ResolveResult.Ok(Enumerable.Range(0, Total).Select(i => $"REF-{i:D4}").ToList());

        public ReadResult Read(string elementRef, IReadOnlyList<string> fields)
        {
            var i = int.Parse(elementRef.Substring(4));
            if (i == GateAt)
            {
                Reached.Set();
                Release.Wait(Wait);
            }
            return ReadResult.Ok(new ElementDto($"UID-{i:D4}", DocumentKey, Array.Empty<string>(),
                new[] { new ParameterDto(Field, $"mark-{i}") }));
        }
    }

    /// <summary>A dedicated "Revit" thread: every Raise wakes it and it runs one RunSlice.</summary>
    private sealed class ThreadDispatcher : IRevitDispatcher, IDisposable
    {
        private readonly SemaphoreSlim _signal = new(0);
        private readonly CancellationTokenSource _stop = new();
        private readonly Thread _thread;
        public RevitWorkQueue? Queue;

        public ThreadDispatcher()
        {
            _thread = new Thread(Loop) { IsBackground = true, Name = "fake-revit" };
            _thread.Start();
        }

        public void Raise() => _signal.Release();

        private void Loop()
        {
            try
            {
                while (true)
                {
                    _signal.Wait(_stop.Token);
                    Queue?.RunSlice(RevitWorkQueue.DefaultBudget);
                }
            }
            catch (OperationCanceledException) { }
        }

        public void Dispose()
        {
            _stop.Cancel();
            _thread.Join(TimeSpan.FromSeconds(10));
        }
    }

    private sealed class Rig : IAsyncDisposable
    {
        private readonly string _sid = $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";
        private readonly IChannelLog _log = new JsonLineChannelLog(TextWriter.Null);
        private readonly AdapterSessionRegistry _sessions = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly CancellationTokenSource _linkCts = new();
        private readonly ThreadDispatcher _dispatcher = new();
        private readonly NamedPipeClientStream _desktop;
        private readonly AdapterLink _link;
        private Task _desktopRun = Task.CompletedTask;
        private Task _addinRun = Task.CompletedTask;
        private Task _linkRun = Task.CompletedTask;
        private long _id = 1;

        public GatedReader Reader { get; } = new();
        public SnapshotStore Snapshots { get; } = new(TimeProvider.System);
        public DocumentTracker Tracker { get; }
        public AdapterIdentity Identity { get; } = AdapterIdentity.Create("2025", "25.0.0.1", Environment.ProcessId, Guid.NewGuid(), AdapterHash);

        public Rig()
        {
            var log = new NullLog();
            _link = new AdapterLink(Identity, () => _sid, new NamedPipeConnector(), TimeProvider.System, log,
                new AdapterLinkOptions
                {
                    PingInterval = TimeSpan.FromMilliseconds(200),
                    InitialBackoff = TimeSpan.FromMilliseconds(50),
                    MaxBackoff = TimeSpan.FromMilliseconds(200),
                    ReplyTimeout = TimeSpan.FromSeconds(5),
                });
            Tracker = new DocumentTracker(_link, Identity.SessionId, TimeProvider.System, log, TimeSpan.FromMilliseconds(30));
            var queue = new RevitWorkQueue(_dispatcher, _link, Reader, Tracker, TimeProvider.System, log, (id, gen) => Poller!.JobFinished(id, gen), _link);
            _dispatcher.Queue = queue;
            Poller = new WorkPoller(_link, _link, queue, log);
            _desktop = new NamedPipeClientStream(".", AgentPipeNames.PipeShortName(_sid), PipeDirection.InOut, PipeOptions.Asynchronous);
        }

        private WorkPoller? Poller { get; }

        public async Task StartAsync(CancellationToken ct)
        {
            var workQueue = new AdapterWorkQueue();
            var notifier = new AdapterNotifier();

            var addin = new MethodRegistry();
            PingMethod.Register(addin);
            AdapterDocumentsMethod.Register(addin, _sessions);
            AdapterTakeWorkMethod.Register(addin, _sessions, workQueue);
            AdapterSnapshotChunkMethod.Register(addin, _sessions, workQueue, Snapshots);
            var addinConnection = new ChannelConnection(new AdapterHelloHandler(new FixedHash(AgentHash), new SkippedPeerProcessCheck(), _sessions, notifier: notifier), addin, _log);
            var addinServer = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), addinConnection, _log,
                maxConnections: AdapterSessionRegistry.MaxSessions,
                onConnectionClosed: ctx => { _sessions.Remove(ctx.ConnectionId); notifier.Remove(ctx.ConnectionId); });
            _addinRun = addinServer.RunAsync(AgentPipeNames.AddinPipeShortName(_sid), _cts.Token);

            var credentials = new DeviceCredentialStore();
            credentials.Set(new DeviceCredentialStore.Credential(Guid.Parse(DeviceId), "TOKEN", "2026-11-25T00:00:00Z"));
            var bindings = new ProjectBindingStore();
            var handshakes = new LocalHandshakeStore();
            var desktop = new MethodRegistry();
            LocalContextMethods.Register(desktop, new FixedHash(AgentHash), credentials, handshakes, bindings, _sessions, TimeProvider.System, workQueue);
            ProjectBindingsMethods.Register(desktop, bindings);
            OpenDocumentsMethods.Register(desktop, credentials, _sessions);
            SnapshotMethods.Register(desktop, credentials, handshakes, bindings, _sessions, workQueue, notifier, Snapshots,
                new IdempotencyKeyStore(), new HmacSnapshotCursorCodec());
            var desktopConnection = new ChannelConnection(new HelloHandler(new FixedHash(AgentHash), new SkippedPeerProcessCheck()), desktop, _log);
            _desktopRun = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), desktopConnection, _log)
                .RunAsync(AgentPipeNames.PipeShortName(_sid), _cts.Token);

            await _desktop.ConnectAsync(ct);
            var hello = HelloExample();
            hello["requestedCapabilities"] = new JsonArray(LocalContextMethods.HandshakeName, LocalContextMethods.ContextName,
                OpenDocumentsMethods.Name, ProjectBindingsMethods.Name, SnapshotMethods.StartName, SnapshotMethods.PageName);
            Ok(await CallAsync("channel.hello", hello, ct));
            Ok(await CallAsync(LocalContextMethods.HandshakeName, new JsonObject
            {
                ["workerBuildHash"] = AgentHash,
                ["expectedAdapterBuildHash"] = AdapterHash,
                ["adapterContractVersion"] = AdapterIdentity.ContractVersion,
                ["nonce"] = "NONCE-SENTINEL-0123456789",
                ["projectId"] = Project,
            }, ct));
        }

        public void StartLink() => _linkRun = _link.RunAsync(_linkCts.Token);

        public async Task<JsonObject> CallAsync(string method, JsonNode payload, CancellationToken ct)
        {
            var request = new JsonObject { ["method"] = method, ["payload"] = payload, ["requestId"] = _id++ };
            await AgentFrameCodec.WriteAsync(_desktop, request, ct);
            return (await AgentFrameCodec.ReadAsync(_desktop, ct))!;
        }

        public async Task<JsonObject> ContextAsync(CancellationToken ct) =>
            Ok(await CallAsync(LocalContextMethods.ContextName, new JsonObject { ["projectId"] = Project }, ct));

        public async Task<JsonObject> UntilAsync(Func<JsonObject, bool> predicate, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            while (true)
            {
                var last = await ContextAsync(ct);
                if (predicate(last) || DateTime.UtcNow > until) return last;
                await Task.Delay(25, ct);
            }
        }

        public async Task<JsonObject> ListAsync(CancellationToken ct) =>
            Ok(await CallAsync(OpenDocumentsMethods.Name, new JsonObject(), ct));

        public async Task PushBindingAsync(string kind, string key, CancellationToken ct) =>
            Assert.Empty(Ok(await CallAsync(ProjectBindingsMethods.Name, new JsonObject
            {
                ["projectId"] = Project,
                ["bindings"] = new JsonArray(new JsonObject { ["bindingId"] = BindingId, ["identityKind"] = kind, ["documentKey"] = key }),
            }, ct)));

        public Task<JsonObject> GetPageAsync(string snapshotId, string? cursor, CancellationToken ct)
        {
            var payload = new JsonObject { ["path"] = new JsonObject { ["projectId"] = Project, ["snapshotId"] = snapshotId } };
            if (cursor is not null) payload["query"] = new JsonObject { ["cursor"] = cursor };
            return CallAsync(SnapshotMethods.PageName, payload, ct);
        }

        public Task<JsonObject> StartSnapshotAsync(JsonObject context, CancellationToken ct)
        {
            var fields = new[] { Field };
            var payload = new JsonObject
            {
                ["path"] = new JsonObject { ["projectId"] = Project },
                ["header"] = new JsonObject { ["Idempotency-Key"] = Guid.NewGuid().ToString("D") },
                ["body"] = new JsonObject
                {
                    ["expectedContext"] = new JsonObject
                    {
                        ["bindingId"] = context["bindingId"]!.GetValue<string>(),
                        ["sessionId"] = context["sessionId"]!.GetValue<string>(),
                        ["documentKey"] = context["documentKey"]!.GetValue<string>(),
                        ["epoch"] = context["epoch"]!.GetValue<long>(),
                        ["revitBuild"] = context["revitBuild"]!.GetValue<string>(),
                    },
                    ["scope"] = new JsonObject
                    {
                        ["kind"] = "ACTIVE_VIEW",
                        ["elementRefs"] = new JsonArray(),
                        ["includeLinks"] = false,
                        ["scopeHash"] = ScopeHash.Compute("ACTIVE_VIEW", Array.Empty<string>(), null, false, fields),
                    },
                    ["fields"] = new JsonArray(Field),
                },
            };
            return CallAsync(SnapshotMethods.StartName, payload, ct);
        }

        /// <summary>Opens one saved, active document, links, and returns the context localContext reports for it.</summary>
        public async Task<JsonObject> BindAsync(CancellationToken ct)
        {
            Tracker.Upsert(1, new DocumentFacts
            {
                IsWorkshared = true,
                WorksharingCentralGuid = Guid.Parse("22222222-2222-4222-8222-222222222222"),
                PathName = @"C:\models\a.rvt",
                Title = "Model",
            });
            Tracker.SetActive(1);
            StartLink();
            var until = DateTime.UtcNow + Wait;
            JsonObject item;
            while (true)
            {
                var list = await ListAsync(ct);
                var items = list["items"]!.AsArray();
                if (items.Count == 1) { item = items[0]!.AsObject(); break; }
                Assert.True(DateTime.UtcNow <= until, "document never listed");
                await Task.Delay(25, ct);
            }
            var key = item["documentKey"]!.GetValue<string>();
            Reader.DocumentKey = key;
            await PushBindingAsync(item["identityKind"]!.GetValue<string>(), key, ct);
            var ready = await UntilAsync(r => r["state"]!.GetValue<string>() == "READY" && r["contexts"]!.AsArray().Count == 1, ct);
            Assert.Equal("READY", ready["state"]!.GetValue<string>());
            return ready["contexts"]!.AsArray().Single()!.AsObject();
        }

        public async ValueTask DisposeAsync()
        {
            Reader.Release.Set();
            Tracker.Dispose();
            _linkCts.Cancel();
            try { await _linkRun.WaitAsync(TimeSpan.FromSeconds(10)); } catch (Exception) { }
            _desktop.Dispose();
            _cts.Cancel();
            try { await Task.WhenAll(_desktopRun, _addinRun).WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _dispatcher.Dispose();
            _cts.Dispose();
            _linkCts.Dispose();
        }
    }

    private static JsonObject Ok(JsonObject reply)
    {
        Assert.True(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["result"]!.AsObject();
    }

    private static string ContractsDir()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "docs", "prd", "contracts");
            if (Directory.Exists(candidate)) return candidate;
        }
        throw new DirectoryNotFoundException("docs/prd/contracts");
    }

    private static JsonObject HelloExample() =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(ContractsDir(), "examples", "agent-channel-hello.json")))!.AsObject();

    private static void AssertPageSchema(JsonObject page)
    {
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var file in Directory.GetFiles(Path.Combine(ContractsDir(), "schemas"), "*.json"))
            options.SchemaRegistry.Register(new Uri(baseUri, Path.GetFileName(file)), JsonSchema.FromText(File.ReadAllText(file)));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "snapshot-page.json"))).Evaluate(page, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }

    private static CancellationTokenSource Deadline() => new(TimeSpan.FromSeconds(30));

    private static async Task<Rig> StartAsync(CancellationToken ct)
    {
        var rig = new Rig();
        try
        {
            await rig.StartAsync(ct);
            return rig;
        }
        catch
        {
            await rig.DisposeAsync();
            throw;
        }
    }

    [Fact]
    public async Task A_full_read_pages_all_450_elements_in_order_and_ends_COMPLETE()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        rig.Reader.GateAt = 10;

        var first = Ok(await rig.StartSnapshotAsync(context, d.Token));
        Assert.True(rig.Reader.Reached.Wait(Wait), "the read never started");
        Assert.Equal("BUSY", (await rig.ContextAsync(d.Token))["state"]!.GetValue<string>());
        rig.Reader.Release.Set();
        await rig.UntilAsync(r => r["state"]!.GetValue<string>() == "READY", d.Token);
        Assert.Equal("READY", (await rig.ContextAsync(d.Token))["state"]!.GetValue<string>());

        var snapshotId = first["snapshotId"]!.GetValue<string>();
        var uniqueIds = new List<string>();
        var page = first;
        var pages = 0;
        while (true)
        {
            AssertPageSchema(page);
            uniqueIds.AddRange(page["elements"]!.AsArray().Select(e => e!["uniqueId"]!.GetValue<string>()));
            pages++;
            var cursor = page["nextCursor"]?.GetValue<string>();
            if (cursor is null) break;
            page = Ok(await rig.GetPageAsync(snapshotId, cursor, d.Token));
            Assert.True(pages < 20, "paging does not end");
        }

        Assert.Equal(Enumerable.Range(0, Total).Select(i => $"UID-{i:D4}"), uniqueIds);
        Assert.True(pages >= 3);
        Assert.Equal("COMPLETE", page["state"]!.GetValue<string>());
        Assert.Equal(page["epochStart"]!.GetValue<long>(), page["epochEnd"]!.GetValue<long>());
        var coverage = page["coverage"]!.AsObject();
        Assert.Equal(Total, coverage["expected"]!.GetValue<long>());
        Assert.Equal(Total, coverage["read"]!.GetValue<long>());
        Assert.Equal(0, coverage["unsupported"]!.GetValue<long>());
        Assert.Equal(0, coverage["failed"]!.GetValue<long>());
    }

    [Fact]
    public async Task An_epoch_change_mid_read_finalises_STALE_and_the_next_page_is_SNAPSHOT_STALE()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        rig.Reader.GateAt = 250;

        var first = Ok(await rig.StartSnapshotAsync(context, d.Token));
        AssertPageSchema(first);
        var snapshotId = first["snapshotId"]!.GetValue<string>();
        var epochStart = context["epoch"]!.GetValue<long>();
        Assert.True(rig.Reader.Reached.Wait(Wait), "the read never reached the gate");
        rig.Tracker.MarkChanged(1);
        rig.Reader.Release.Set();

        // The job is finished once the session is READY again; the agent knows the new epoch once the listing shows it.
        var ready = await rig.UntilAsync(r => r["state"]!.GetValue<string>() == "READY", d.Token);
        Assert.Equal("READY", ready["state"]!.GetValue<string>());
        var until = DateTime.UtcNow + Wait;
        while (true)
        {
            var list = await rig.ListAsync(d.Token);
            if (list["items"]!.AsArray().Any(i => i!["epoch"]!.GetValue<long>() > epochStart)) break;
            Assert.True(DateTime.UtcNow <= until, "the agent never saw the new epoch");
            await Task.Delay(25, d.Token);
        }

        // The page check alone rejects on the agent's epoch; the stored state proves the job itself finalised STALE.
        Assert.True(rig.Snapshots.TryGet(Guid.Parse(snapshotId), out var view));
        Assert.Equal(SnapshotState.Stale, view.State);
        Assert.NotEqual(view.EpochStart, view.EpochEnd);

        var cursor = first["nextCursor"]?.GetValue<string>();
        Assert.NotNull(cursor);
        var reply = await rig.GetPageAsync(snapshotId, cursor, d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("SNAPSHOT_STALE", reply["error"]!["code"]!.GetValue<string>());
        Assert.Null(reply["result"]);
        Assert.DoesNotContain("UID-", reply.ToJsonString());
    }
}
