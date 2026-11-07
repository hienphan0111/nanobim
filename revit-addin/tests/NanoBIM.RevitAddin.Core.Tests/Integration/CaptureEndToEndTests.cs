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
using agent::NanoBIM.Agent.Captures;
using agent::NanoBIM.Agent.Snapshots;
using agent::NanoBIM.Agent.Work;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;
using AgentFrameCodec = agent::NanoBIM.Agent.Channel.FrameCodec;
using AgentPipeNames = agent::NanoBIM.Agent.Identity.PipeNames;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>
/// captureViewpoint to SNAPSHOT_STALE across the real agent pipes (F-RVT-CAPTURE): Core AdapterLink + DocumentTracker +
/// WorkPoller + RevitWorkQueue + CaptureJob over a fake IViewCapturer, driven only through desktop-pipe requests.
/// Same real named-pipe streams as SnapshotEndToEndTests, so these are plain facts too. No sleeps decide an outcome:
/// the fake capturer runs on the fake Revit thread and bumps the epoch itself.
/// </summary>
public class CaptureEndToEndTests
{
    private const string Project = "11111111-1111-4111-8111-111111111111";
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    private const string BindingId = "33333333-3333-4333-8333-333333333333";
    private const string View3D = "VIEW-3D-1";
    private const string OtherView = "VIEW-PLAN-2";
    private static readonly string AgentHash = new('b', 64);
    private static readonly string AdapterHash = new('c', 64);
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);
    private static readonly string[] ElementIds = { "ELEM-A", "ELEM-B" };

    // A valid 1x1 PNG.
    private static readonly byte[] Png = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class NullLog : IAdapterLog
    {
        public void Write(string level, string name, string? detail) { }
    }

    private sealed class NoReader : ISnapshotReader
    {
        public bool IsKnownBuiltin(string name) => false;
        public ResolveResult Resolve(JsonObject scope, string documentKey) => ResolveResult.Failure("X");
        public ReadResult Read(string elementRef, IReadOnlyList<string> fields) => throw new NotSupportedException();
    }

    /// <summary>Writes the PNG into the output directory; optionally bumps the epoch while "capturing".</summary>
    private sealed class FakeCapturer : IViewCapturer
    {
        public int Calls;
        public bool BumpEpoch;
        public byte[] Written = Array.Empty<byte>();
        public string OutputDirectory = "";
        public Guid WorkId;
        public DocumentTracker? Tracker;

        public NanoBIM.RevitAddin.Core.Work.CaptureOutcome Capture(CaptureWorkItem item, int handleId)
        {
            Interlocked.Increment(ref Calls);
            OutputDirectory = item.OutputDirectory;
            WorkId = item.WorkId;
            Written = (byte[])Png.Clone();
            File.WriteAllBytes(Path.Combine(item.OutputDirectory, "view.png"), Written);
            if (BumpEpoch) Tracker!.MarkChanged(handleId);
            return NanoBIM.RevitAddin.Core.Work.CaptureOutcome.Success("view.png", 1, 1, null, ElementIds);
        }
    }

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

        public string Root { get; } = Directory.CreateTempSubdirectory("capture-e2e").FullName;
        public FakeCapturer Capturer { get; } = new();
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
            Capturer.Tracker = Tracker;
            var queue = new RevitWorkQueue(_dispatcher, _link, new NoReader(), Tracker, TimeProvider.System, log,
                (id, gen) => Poller!.JobFinished(id, gen), _link, Capturer, Tracker);
            _dispatcher.Queue = queue;
            Poller = new WorkPoller(_link, _link, queue, log, Path.IsPathFullyQualified);
            _desktop = new NamedPipeClientStream(".", AgentPipeNames.PipeShortName(_sid), PipeDirection.InOut, PipeOptions.Asynchronous);
        }

        private WorkPoller? Poller { get; }

        public async Task StartAsync(CancellationToken ct)
        {
            var workQueue = new AdapterWorkQueue();
            var notifier = new AdapterNotifier();
            var captureWaiters = new CaptureWaiters();
            Captures = new CaptureStore(Path.Combine(Root, "captures"), TimeProvider.System);

            var addin = new MethodRegistry();
            PingMethod.Register(addin);
            AdapterDocumentsMethod.Register(addin, _sessions);
            AdapterTakeWorkMethod.Register(addin, _sessions, workQueue);
            AdapterCaptureResultMethod.Register(addin, _sessions, workQueue, captureWaiters);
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
            CaptureMethods.Register(desktop, credentials, handshakes, bindings, _sessions, workQueue, notifier, Captures, captureWaiters,
                new IdempotencyKeyStore(), TimeProvider.System);
            ViewpointImageMethods.Register(desktop, credentials, handshakes, Captures);
            var desktopConnection = new ChannelConnection(new HelloHandler(new FixedHash(AgentHash), new SkippedPeerProcessCheck()), desktop, _log);
            _desktopRun = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), desktopConnection, _log)
                .RunAsync(AgentPipeNames.PipeShortName(_sid), _cts.Token);

            await _desktop.ConnectAsync(ct);
            var hello = HelloExample();
            hello["requestedCapabilities"] = new JsonArray(LocalContextMethods.HandshakeName, LocalContextMethods.ContextName,
                OpenDocumentsMethods.Name, ProjectBindingsMethods.Name, CaptureMethods.Name, ViewpointImageMethods.Name);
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

        public CaptureStore Captures { get; private set; } = null!;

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

        public async Task<JsonObject> ListUntilAsync(Func<JsonObject, bool> predicate, string what, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            while (true)
            {
                var list = await ListAsync(ct);
                if (list["items"]!.AsArray().Any(i => predicate(i!.AsObject()))) return list;
                Assert.True(DateTime.UtcNow <= until, what);
                await Task.Delay(25, ct);
            }
        }

        public async Task PushBindingAsync(string kind, string key, CancellationToken ct) =>
            Assert.Empty(Ok(await CallAsync(ProjectBindingsMethods.Name, new JsonObject
            {
                ["projectId"] = Project,
                ["bindings"] = new JsonArray(new JsonObject { ["bindingId"] = BindingId, ["identityKind"] = kind, ["documentKey"] = key }),
            }, ct)));

        public Task<JsonObject> CaptureAsync(JsonObject context, string viewUniqueId, CancellationToken ct)
        {
            var payload = new JsonObject
            {
                ["path"] = new JsonObject { ["projectId"] = Project },
                ["header"] = new JsonObject { ["Idempotency-Key"] = Guid.NewGuid().ToString("D") },
                ["body"] = new JsonObject
                {
                    ["expectedContext"] = context.DeepClone(),
                    ["viewUniqueId"] = viewUniqueId,
                    ["scope"] = new JsonObject
                    {
                        ["kind"] = "ACTIVE_VIEW",
                        ["elementRefs"] = new JsonArray(),
                        ["includeLinks"] = false,
                        ["scopeHash"] = ScopeHash.Compute("ACTIVE_VIEW", Array.Empty<string>(), null, false, Array.Empty<string>()),
                    },
                },
            };
            return CallAsync(CaptureMethods.Name, payload, ct);
        }

        public Task<JsonObject> ReadImageAsync(string viewpointId, long offset, CancellationToken ct) =>
            CallAsync(ViewpointImageMethods.Name, new JsonObject { ["projectId"] = Project, ["viewpointId"] = viewpointId, ["offset"] = offset }, ct);

        /// <summary>Opens one saved, active document with an active 3D view, links, and returns its localContext context.</summary>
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
            Tracker.SetActiveView(1, new ActiveViewFacts(View3D, "{3D}", "ThreeD", false));
            StartLink();
            var list = await ListUntilAsync(i => i["activeView"] is not null, "document never listed with its active view", ct);
            var item = list["items"]!.AsArray().Single()!.AsObject();
            Assert.Equal(View3D, item["activeView"]!["uniqueId"]!.GetValue<string>());
            var key = item["documentKey"]!.GetValue<string>();
            await PushBindingAsync(item["identityKind"]!.GetValue<string>(), key, ct);
            var ready = await UntilAsync(r => r["state"]!.GetValue<string>() == "READY" && r["contexts"]!.AsArray().Count == 1, ct);
            Assert.Equal("READY", ready["state"]!.GetValue<string>());
            return ready["contexts"]!.AsArray().Single()!.AsObject();
        }

        public async ValueTask DisposeAsync()
        {
            Tracker.Dispose();
            _linkCts.Cancel();
            try { await _linkRun.WaitAsync(TimeSpan.FromSeconds(10)); } catch (Exception) { }
            _desktop.Dispose();
            _cts.Cancel();
            try { await Task.WhenAll(_desktopRun, _addinRun).WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _dispatcher.Dispose();
            _cts.Dispose();
            _linkCts.Dispose();
            try { Directory.Delete(Root, true); } catch (IOException) { }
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

    private static void AssertSchema(string schemaFile, JsonNode instance)
    {
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var file in Directory.GetFiles(Path.Combine(ContractsDir(), "schemas"), "*.json"))
            options.SchemaRegistry.Register(new Uri(baseUri, Path.GetFileName(file)), JsonSchema.FromText(File.ReadAllText(file)));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, schemaFile))).Evaluate(instance, options);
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

    private static string Sha256Hex(byte[] bytes) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();

    private static void AssertNoFiles(string dir)
    {
        Assert.True(!Directory.Exists(dir) || !Directory.EnumerateFileSystemEntries(dir).Any(), $"{dir} still holds files");
    }

    [Fact]
    public async Task A_capture_returns_a_valid_viewpoint_whose_image_hash_matches_the_bytes_written()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);

        var viewpoint = Ok(await rig.CaptureAsync(context, View3D, d.Token));

        AssertSchema("viewpoint.json", viewpoint);
        Assert.Equal(1, rig.Capturer.Calls);
        var target = viewpoint["target"]!.AsObject();
        Assert.True(JsonNode.DeepEquals(context, target["context"]), target["context"]!.ToJsonString());
        Assert.Equal(View3D, target["viewUniqueId"]!.GetValue<string>());
        Assert.Equal(ElementIds, target["elementUniqueIds"]!.AsArray().Select(e => e!.GetValue<string>()));

        var viewpointId = viewpoint["id"]!.GetValue<string>();
        var bytes = new List<byte>();
        long offset = 0;
        string? sha = null;
        while (true)
        {
            var chunk = Ok(await rig.ReadImageAsync(viewpointId, offset, d.Token));
            AssertSchema("agent-viewpoint-image-chunk.json", chunk);
            sha = chunk["sha256"]!.GetValue<string>();
            bytes.AddRange(Convert.FromBase64String(chunk["dataBase64"]!.GetValue<string>()));
            if (chunk["nextOffset"] is null) break;
            offset = chunk["nextOffset"]!.GetValue<long>();
            Assert.True(bytes.Count < 100_000_000, "paging does not end");
        }

        Assert.Equal(rig.Capturer.Written, bytes.ToArray());
        Assert.Equal(Sha256Hex(rig.Capturer.Written), viewpoint["imageSha256"]!.GetValue<string>());
        Assert.Equal(viewpoint["imageSha256"]!.GetValue<string>(), sha);
        Assert.Equal(sha, Sha256Hex(bytes.ToArray()));
    }

    [Fact]
    public async Task An_epoch_change_during_the_capture_is_SNAPSHOT_STALE_and_leaves_no_image_or_viewpoint()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        rig.Capturer.BumpEpoch = true;

        var reply = await rig.CaptureAsync(context, View3D, d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("SNAPSHOT_STALE", reply["error"]!["code"]!.GetValue<string>());
        Assert.Null(reply["result"]);
        Assert.Equal(1, rig.Capturer.Calls);
        Assert.NotEqual(Guid.Empty, rig.Capturer.WorkId);
        // The fake really wrote the file, then both the add-in cleanup and the agent must have removed it.
        AssertNoFiles(rig.Capturer.OutputDirectory);
        AssertNoFiles(Path.Combine(rig.Root, "captures", rig.Capturer.WorkId.ToString("D")));
        AssertNoFiles(Path.Combine(rig.Root, "captures"));
        // The empty captures root above is the proof that no viewpoint is stored (a stored entry keeps its file under
        // captures\<workId>). The stale reply carries no viewpoint id, so this read only checks the NOT_FOUND contract.
        var read = await rig.ReadImageAsync(Guid.NewGuid().ToString("D"), 0, d.Token);
        Assert.False(read["ok"]!.GetValue<bool>(), read.ToJsonString());
        Assert.Equal("NOT_FOUND", read["error"]!["code"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_capture_with_the_old_view_after_the_active_view_changed_is_CONTEXT_MISMATCH_and_never_calls_the_capturer()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);

        rig.Tracker.SetActiveView(1, new ActiveViewFacts(OtherView, "Level 1", "FloorPlan", false));
        await rig.ListUntilAsync(i => i["activeView"]?["uniqueId"]?.GetValue<string>() == OtherView, "the agent never saw the new active view", d.Token);
        var fresh = (await rig.ContextAsync(d.Token))["contexts"]!.AsArray().Single()!.AsObject();

        var reply = await rig.CaptureAsync(fresh, View3D, d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("CONTEXT_MISMATCH", reply["error"]!["code"]!.GetValue<string>());
        Assert.Equal(0, rig.Capturer.Calls);
        AssertNoFiles(Path.Combine(rig.Root, "captures"));
    }
}
