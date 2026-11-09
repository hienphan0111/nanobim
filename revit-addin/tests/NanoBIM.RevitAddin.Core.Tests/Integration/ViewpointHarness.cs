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
/// Shared rig of the viewpoint end-to-end tests: the agent in process on real named pipes, the add-in Core linked over
/// AdapterLink, and fake capturer and focuser. Used by CaptureEndToEndTests and FocusEndToEndTests.
/// </summary>
internal static class ViewpointHarness
{
    internal const string Project = "11111111-1111-4111-8111-111111111111";
    internal const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    internal const string BindingId = "33333333-3333-4333-8333-333333333333";
    internal const string View3D = "VIEW-3D-1";
    internal const string OtherView = "VIEW-PLAN-2";
    internal static readonly string AgentHash = new('b', 64);
    internal static readonly string AdapterHash = new('c', 64);
    internal static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);
    internal static readonly string[] ElementIds = { "ELEM-A", "ELEM-B" };

    // A valid 1x1 PNG.
    internal static readonly byte[] Png = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");

    internal sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    internal sealed class NullLog : IAdapterLog
    {
        public void Write(string level, string name, string? detail) { }
    }

    internal sealed class NoReader : ISnapshotReader
    {
        public bool IsKnownBuiltin(string name) => false;
        public ResolveResult Resolve(JsonObject scope, string documentKey) => ResolveResult.Failure("X");
        public ReadResult Read(string elementRef, IReadOnlyList<string> fields) => throw new NotSupportedException();
    }

    /// <summary>Writes the PNG into the output directory; optionally bumps the epoch while "capturing".</summary>
    internal sealed class FakeCapturer : IViewCapturer
    {
        public int Calls;
        public bool BumpEpoch;
        public byte[] Written = Array.Empty<byte>();
        public string OutputDirectory = "";
        public Guid WorkId;
        public DocumentTracker? Tracker;
        public CaptureCamera? Camera;

        public NanoBIM.RevitAddin.Core.Work.CaptureOutcome Capture(CaptureWorkItem item, int handleId)
        {
            Interlocked.Increment(ref Calls);
            OutputDirectory = item.OutputDirectory;
            WorkId = item.WorkId;
            Written = (byte[])Png.Clone();
            File.WriteAllBytes(Path.Combine(item.OutputDirectory, "view.png"), Written);
            if (BumpEpoch) Tracker!.MarkChanged(handleId);
            return NanoBIM.RevitAddin.Core.Work.CaptureOutcome.Success("view.png", 1, 1, Camera, ElementIds);
        }
    }

    /// <summary>Counts calls and returns a scripted outcome; optionally bumps the epoch while "focusing".</summary>
    internal sealed class FakeFocuser : IViewFocuser
    {
        public int Calls;
        public bool BumpEpoch;
        public FocusOutcome Outcome = FocusOutcome.Success(View3D, ElementIds, 0);
        public DocumentTracker? Tracker;

        public FocusOutcome Focus(FocusWorkItem item, int handleId)
        {
            Interlocked.Increment(ref Calls);
            if (BumpEpoch) Tracker!.MarkChanged(handleId);
            return Outcome;
        }
    }

    /// <summary>The tracker supplies the epoch and handle; the active view is whatever the test says.</summary>
    internal sealed class FakeFocusDocuments(DocumentTracker tracker) : IFocusDocumentSource
    {
        public string? ActiveView = View3D;
        public DocumentStatus? GetStatus(string documentKey) => tracker.GetStatus(documentKey);
        public int? GetHandle(string documentKey) => tracker.GetHandle(documentKey);
        public string? ActiveViewUniqueId(int handleId) => ActiveView;
    }

    /// <summary>Records every byte on the add-in channel, per direction, so the frames can be decoded and validated later.</summary>
    internal sealed class TapStream(Stream inner, FrameTap tap) : Stream
    {
        public override bool CanRead => inner.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => inner.CanWrite;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => inner.Flush();
        public override Task FlushAsync(CancellationToken ct) => inner.FlushAsync(ct);
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            var n = await inner.ReadAsync(buffer, ct).ConfigureAwait(false);
            tap.Record(false, buffer.Span[..n]);
            return n;
        }

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken ct = default)
        {
            tap.Record(true, buffer.Span);
            await inner.WriteAsync(buffer, ct).ConfigureAwait(false);
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
            ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
            WriteAsync(buffer.AsMemory(offset, count), ct).AsTask();

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }
    }

    internal sealed class FrameTap : IPipeConnector
    {
        private readonly object _gate = new();
        private readonly List<byte> _sent = new();
        private readonly List<byte> _received = new();

        public void Record(bool sent, ReadOnlySpan<byte> bytes)
        {
            lock (_gate) (sent ? _sent : _received).AddRange(bytes.ToArray());
        }

        public async Task<Stream> ConnectAsync(string pipeShortName, CancellationToken ct) =>
            new TapStream(await new NamedPipeConnector().ConnectAsync(pipeShortName, ct), this);

        /// <summary>Complete frames add-in to agent (requests) and agent to add-in (replies and notifications), in order.</summary>
        public (IReadOnlyList<JsonObject> Requests, IReadOnlyList<JsonObject> Received) Frames()
        {
            byte[] sent, received;
            lock (_gate)
            {
                sent = _sent.ToArray();
                received = _received.ToArray();
            }
            return (Decode(sent), Decode(received));
        }

        private static IReadOnlyList<JsonObject> Decode(byte[] bytes)
        {
            var frames = new List<JsonObject>();
            var pos = 0;
            while (pos + 4 <= bytes.Length)
            {
                var len = (int)BitConverter.ToUInt32(bytes, pos);
                if (pos + 4 + len > bytes.Length) break; // an unfinished tail
                frames.Add(JsonNode.Parse(bytes.AsSpan(pos + 4, len))!.AsObject());
                pos += 4 + len;
            }
            return frames;
        }
    }

    internal sealed class ThreadDispatcher : IRevitDispatcher, IDisposable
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

    internal sealed class Rig : IAsyncDisposable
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

        public string Root { get; } = Directory.CreateTempSubdirectory("viewpoint-e2e").FullName;
        public FakeCapturer Capturer { get; } = new();
        public FakeFocuser Focuser { get; } = new();
        public FakeFocusDocuments FocusDocuments { get; private set; } = null!;
        public FrameTap Tap { get; } = new();
        public DocumentTracker Tracker { get; }
        public AdapterIdentity Identity { get; } = AdapterIdentity.Create("2025", "25.0.0.1", Environment.ProcessId, Guid.NewGuid(), AdapterHash);

        public Rig()
        {
            var log = new NullLog();
            _link = new AdapterLink(Identity, () => _sid, Tap, TimeProvider.System, log,
                new AdapterLinkOptions
                {
                    PingInterval = TimeSpan.FromMilliseconds(200),
                    InitialBackoff = TimeSpan.FromMilliseconds(50),
                    MaxBackoff = TimeSpan.FromMilliseconds(200),
                    ReplyTimeout = TimeSpan.FromSeconds(5),
                });
            Tracker = new DocumentTracker(_link, Identity.SessionId, TimeProvider.System, log, TimeSpan.FromMilliseconds(30));
            Capturer.Tracker = Tracker;
            Focuser.Tracker = Tracker;
            FocusDocuments = new FakeFocusDocuments(Tracker);
            var queue = new RevitWorkQueue(_dispatcher, _link, new NoReader(), Tracker, TimeProvider.System, log,
                (id, gen) => Poller!.JobFinished(id, gen), _link, Capturer, Tracker, Focuser, FocusDocuments);
            _dispatcher.Queue = queue;
            Poller = new WorkPoller(_link, _link, queue, log, Path.IsPathFullyQualified);
            _desktop = new NamedPipeClientStream(".", AgentPipeNames.PipeShortName(_sid), PipeDirection.InOut, PipeOptions.Asynchronous);
        }

        private WorkPoller? Poller { get; }

        public async Task StartAsync(CancellationToken ct)
        {
            var workQueue = new AdapterWorkQueue();
            var notifier = new AdapterNotifier();
            var waiters = new WorkWaiters();
            Captures = new CaptureStore(Path.Combine(Root, "captures"), TimeProvider.System);

            var addin = new MethodRegistry();
            PingMethod.Register(addin);
            AdapterDocumentsMethod.Register(addin, _sessions);
            AdapterTakeWorkMethod.Register(addin, _sessions, workQueue);
            AdapterCaptureResultMethod.Register(addin, _sessions, workQueue, waiters);
            AdapterFocusResultMethod.Register(addin, _sessions, workQueue, waiters);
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
            CaptureMethods.Register(desktop, credentials, handshakes, bindings, _sessions, workQueue, notifier, Captures, waiters,
                new IdempotencyKeyStore(), TimeProvider.System);
            var focusResults = new FocusResultCache();
            FocusMethods.Register(desktop, credentials, handshakes, bindings, _sessions, workQueue, notifier, Captures, waiters, focusResults);
            FocusTargetMethod.Register(desktop, credentials, handshakes, bindings, _sessions, workQueue, notifier, waiters, focusResults);
            ViewpointImageMethods.Register(desktop, credentials, handshakes, Captures);
            var desktopConnection = new ChannelConnection(new HelloHandler(new FixedHash(AgentHash), new SkippedPeerProcessCheck()), desktop, _log);
            _desktopRun = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), desktopConnection, _log)
                .RunAsync(AgentPipeNames.PipeShortName(_sid), _cts.Token);

            await _desktop.ConnectAsync(ct);
            var hello = HelloExample();
            hello["requestedCapabilities"] = new JsonArray(LocalContextMethods.HandshakeName, LocalContextMethods.ContextName,
                OpenDocumentsMethods.Name, ProjectBindingsMethods.Name, CaptureMethods.Name, ViewpointImageMethods.Name, FocusMethods.Name, FocusTargetMethod.Name);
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

        public Task<JsonObject> FocusAsync(string viewpointId, JsonObject context, CancellationToken ct, string? idempotencyKey = null) =>
            CallAsync(FocusMethods.Name, new JsonObject
            {
                ["path"] = new JsonObject { ["projectId"] = Project },
                ["header"] = new JsonObject { ["Idempotency-Key"] = idempotencyKey ?? Guid.NewGuid().ToString("D") },
                ["body"] = new JsonObject { ["viewpointId"] = viewpointId, ["expectedContext"] = context.DeepClone() },
            }, ct);

        /// <summary>Sends agent.focusTarget: a server viewpoint target (its own context) focused under the current expected context.</summary>
        public Task<JsonObject> FocusTargetAsync(JsonObject target, JsonObject expectedContext, string idempotencyKey, CancellationToken ct) =>
            CallAsync(FocusTargetMethod.Name, new JsonObject
            {
                ["projectId"] = Project,
                ["idempotencyKey"] = idempotencyKey,
                ["expectedContext"] = expectedContext.DeepClone(),
                ["target"] = target.DeepClone(),
            }, ct);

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

    internal static JsonObject Ok(JsonObject reply)
    {
        Assert.True(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["result"]!.AsObject();
    }

    internal static string ContractsDir()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "docs", "prd", "contracts");
            if (Directory.Exists(candidate)) return candidate;
        }
        throw new DirectoryNotFoundException("docs/prd/contracts");
    }

    internal static JsonObject HelloExample() =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(ContractsDir(), "examples", "agent-channel-hello.json")))!.AsObject();

    private static readonly Uri SchemaBase = new("https://contracts.test/");
    private static readonly object SchemaGate = new();

    // Parsed once: rebuilding the registry for every frame made a focus scenario take about ten seconds.
    private static readonly Lazy<EvaluationOptions> SchemaOptions = new(() =>
    {
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        foreach (var file in Directory.GetFiles(Path.Combine(ContractsDir(), "schemas"), "*.json"))
            options.SchemaRegistry.Register(new Uri(SchemaBase, Path.GetFileName(file)), JsonSchema.FromText(File.ReadAllText(file)));
        return options;
    });

    /// <summary>Validates against a contract schema; schemaFile may point into its $defs ("file.json#/$defs/name").</summary>
    internal static void AssertSchema(string schemaFile, JsonNode instance)
    {
        var schema = JsonSchema.FromText(new JsonObject { ["$ref"] = new Uri(SchemaBase, schemaFile).ToString() }.ToJsonString());
        EvaluationResults validation;
        // The test classes run in parallel and share the registry; evaluate one at a time.
        lock (SchemaGate) validation = schema.Evaluate(instance, SchemaOptions.Value);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }

    internal static CancellationTokenSource Deadline() => new(TimeSpan.FromSeconds(30));

    internal static async Task<Rig> StartAsync(CancellationToken ct)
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

    internal static string Sha256Hex(byte[] bytes) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();

    internal static void AssertNoFiles(string dir)
    {
        Assert.True(!Directory.Exists(dir) || !Directory.EnumerateFileSystemEntries(dir).Any(), $"{dir} still holds files");
    }
}
