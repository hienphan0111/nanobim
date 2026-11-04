extern alias agent;

using System.IO.Pipes;
using System.Text;
using System.Text.Json.Nodes;
using Json.Schema;
using agent::NanoBIM.Agent.Channel;
using agent::NanoBIM.Agent.Credentials;
using agent::NanoBIM.Agent.Handshake;
using agent::NanoBIM.Agent.Logging;
using agent::NanoBIM.Agent.Methods;
using agent::NanoBIM.Agent.Pipes;
using NanoBIM.RevitAddin.Core.Documents;
using Xunit;
using AgentFrameCodec = agent::NanoBIM.Agent.Channel.FrameCodec;
using AgentPipeNames = agent::NanoBIM.Agent.Identity.PipeNames;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>AdapterLink (add-in Core) against the real agent add-in PipeServer, observed through local.localContext.</summary>
public class AgentEndToEndTests
{
    private const string Project = "11111111-1111-4111-8111-111111111111";
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    // agent-channel-hello.json expects this agent build hash.
    private static readonly string AgentHash = new('b', 64);
    private static readonly string AdapterHash = new('c', 64);
    private static readonly string OtherHash = new('d', 64);
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(5);

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class MemoryAdapterLog : IAdapterLog
    {
        private readonly StringBuilder _text = new();
        public void Write(string level, string name, string? detail)
        {
            lock (_text) _text.AppendLine($"{level}|{name}|{detail}");
        }
        public override string ToString()
        {
            lock (_text) return _text.ToString();
        }
    }

    /// <summary>A string sink that can be read while the pipe threads are still writing to it.</summary>
    private sealed class LockedTextWriter : TextWriter
    {
        private readonly StringBuilder _text = new();
        public override Encoding Encoding => Encoding.UTF8;
        public override void Write(char value)
        {
            lock (_text) _text.Append(value);
        }
        public override void Write(string? value)
        {
            lock (_text) _text.Append(value);
        }
        public override string ToString()
        {
            lock (_text) return _text.ToString();
        }
    }

    private sealed class Rig : IAsyncDisposable
    {
        // One SID names both pipes, as in Program.cs.
        private readonly string _sid = $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";
        private readonly LockedTextWriter _channelText = new();
        private readonly MemoryAdapterLog _adapterLog = new();
        private readonly IChannelLog _log;
        private readonly List<DocumentTracker> _trackers = new();
        private readonly AdapterSessionRegistry _sessions = new();
        private readonly CancellationTokenSource _desktopCts = new();
        private readonly AdapterLink _link;
        private Task _desktopRun = Task.CompletedTask;
        private CancellationTokenSource _addinCts = new();
        private Task _addinRun = Task.CompletedTask;
        private CancellationTokenSource? _linkCts;
        private Task _linkRun = Task.CompletedTask;
        private NamedPipeClientStream? _desktop;
        private long _id = 1;

        public AdapterIdentity Identity { get; } = AdapterIdentity.Create("2025", "25.0.0.1", Environment.ProcessId, Guid.NewGuid(), AdapterHash);

        /// <summary>Everything either side logged; used to prove keys and titles never reach a log.</summary>
        public string LogText => _channelText.ToString() + _adapterLog.ToString();

        public Rig()
        {
            _log = new JsonLineChannelLog(_channelText);
            _link = new AdapterLink(Identity, () => _sid, new NamedPipeConnector(), TimeProvider.System, _adapterLog,
                new AdapterLinkOptions
                {
                    PingInterval = TimeSpan.FromMilliseconds(200),
                    InitialBackoff = TimeSpan.FromMilliseconds(50),
                    MaxBackoff = TimeSpan.FromMilliseconds(200),
                    ReplyTimeout = TimeSpan.FromSeconds(2),
                });
        }

        public void StartAddinServer()
        {
            _addinCts.Dispose();
            _addinCts = new CancellationTokenSource();
            var methods = new MethodRegistry();
            PingMethod.Register(methods);
            AdapterDocumentsMethod.Register(methods, _sessions);
            var peer = new SkippedPeerProcessCheck();
            var connection = new ChannelConnection(new AdapterHelloHandler(new FixedHash(AgentHash), peer, _sessions), methods, _log);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), connection, _log,
                maxConnections: AdapterSessionRegistry.MaxSessions,
                onConnectionClosed: ctx => _sessions.Remove(ctx.ConnectionId));
            _addinRun = server.RunAsync(AgentPipeNames.AddinPipeShortName(_sid), _addinCts.Token);
        }

        public async Task StopAddinServerAsync()
        {
            _addinCts.Cancel();
            try { await _addinRun.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
        }

        public void StartLink()
        {
            _linkCts = new CancellationTokenSource();
            _linkRun = _link.RunAsync(_linkCts.Token);
        }

        public async Task StopLinkAsync()
        {
            _linkCts!.Cancel();
            await _linkRun.WaitAsync(TimeSpan.FromSeconds(10));
        }

        public DocumentTracker CreateTracker()
        {
            var tracker = new DocumentTracker(_link, Identity.SessionId, TimeProvider.System, _adapterLog, TimeSpan.FromMilliseconds(30));
            _trackers.Add(tracker);
            return tracker;
        }

        public async Task StartDesktopAsync(CancellationToken ct, bool enrolled = true)
        {
            var methods = new MethodRegistry();
            var credentials = new DeviceCredentialStore();
            if (enrolled) credentials.Set(new DeviceCredentialStore.Credential(Guid.Parse(DeviceId), "TOKEN", "2026-11-25T00:00:00Z"));
            var bindings = new ProjectBindingStore();
            LocalContextMethods.Register(methods, new FixedHash(AgentHash), credentials, new LocalHandshakeStore(), bindings, _sessions, TimeProvider.System);
            ProjectBindingsMethods.Register(methods, bindings);
            OpenDocumentsMethods.Register(methods, credentials, _sessions);
            var connection = new ChannelConnection(new HelloHandler(new FixedHash(AgentHash), new SkippedPeerProcessCheck()), methods, _log);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), connection, _log);
            var desktopName = AgentPipeNames.PipeShortName(_sid);
            _desktopRun = server.RunAsync(desktopName, _desktopCts.Token);
            _desktop = new NamedPipeClientStream(".", desktopName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await _desktop.ConnectAsync(ct);
            var hello = HelloExample();
            hello["requestedCapabilities"] = new JsonArray(LocalContextMethods.HandshakeName, LocalContextMethods.ContextName, OpenDocumentsMethods.Name, ProjectBindingsMethods.Name);
            Ok(await CallAsync("channel.hello", hello, ct));
        }

        public async Task<JsonObject> CallAsync(string method, JsonNode payload, CancellationToken ct)
        {
            var request = new JsonObject { ["method"] = method, ["payload"] = payload, ["requestId"] = _id++ };
            await AgentFrameCodec.WriteAsync(_desktop!, request, ct);
            return (await AgentFrameCodec.ReadAsync(_desktop!, ct))!;
        }

        public async Task StoreHandshakeAsync(string expectedAdapterHash, CancellationToken ct)
        {
            var reply = await CallAsync(LocalContextMethods.HandshakeName, new JsonObject
            {
                ["workerBuildHash"] = AgentHash,
                ["expectedAdapterBuildHash"] = expectedAdapterHash,
                ["adapterContractVersion"] = AdapterIdentity.ContractVersion,
                ["nonce"] = "NONCE-SENTINEL-0123456789",
                ["projectId"] = Project,
            }, ct);
            Ok(reply);
        }

        public async Task<JsonObject> ContextAsync(CancellationToken ct) =>
            Ok(await CallAsync(LocalContextMethods.ContextName, new JsonObject { ["projectId"] = Project }, ct));

        /// <summary>Polls localContext until the state matches or 5 s pass.</summary>
        public async Task<JsonObject> UntilStateAsync(string state, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            JsonObject last;
            while (true)
            {
                last = await ContextAsync(ct);
                if (last["state"]!.GetValue<string>() == state || DateTime.UtcNow > until) return last;
                await Task.Delay(25, ct);
            }
        }

        /// <summary>Pushes the project's bindings through agent.setProjectBindings and asserts the empty result.</summary>
        public async Task PushBindingsAsync(JsonArray bindings, CancellationToken ct)
        {
            var result = Ok(await CallAsync(ProjectBindingsMethods.Name, new JsonObject { ["projectId"] = Project, ["bindings"] = bindings }, ct));
            Assert.Empty(result);
        }

        /// <summary>Polls localContext until the contexts count meets the predicate or 5 s pass.</summary>
        public async Task<JsonObject> UntilContextsAsync(Func<int, bool> predicate, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            while (true)
            {
                var last = await ContextAsync(ct);
                if (predicate(last["contexts"]!.AsArray().Count) || DateTime.UtcNow > until) return last;
                await Task.Delay(25, ct);
            }
        }

        public Task<JsonObject> ListRawAsync(CancellationToken ct) => CallAsync(OpenDocumentsMethods.Name, new JsonObject(), ct);

        public async Task<JsonObject> ListAsync(CancellationToken ct)
        {
            var result = Ok(await ListRawAsync(ct));
            AssertSchema(result, "open-document-list.json");
            return result;
        }

        /// <summary>Polls the listing until the predicate holds or 5 s pass; returns the last (schema-valid) result.</summary>
        public async Task<JsonObject> UntilListAsync(Func<JsonArray, bool> predicate, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            while (true)
            {
                var last = await ListAsync(ct);
                if (predicate(last["items"]!.AsArray()) || DateTime.UtcNow > until) return last;
                await Task.Delay(25, ct);
            }
        }

        /// <summary>Waits until the agent store holds this many documents from the add-in, bypassing the desktop method.</summary>
        public async Task UntilStoredDocumentsAsync(int count, CancellationToken ct)
        {
            var until = DateTime.UtcNow + Wait;
            while (_sessions.Snapshot().Sum(s => s.Documents.Count) != count)
            {
                Assert.True(DateTime.UtcNow <= until, $"agent store never held {count} document(s)");
                await Task.Delay(25, ct);
            }
        }

        public async ValueTask DisposeAsync()
        {
            foreach (var t in _trackers) t.Dispose();
            if (_linkCts is not null)
            {
                _linkCts.Cancel();
                try { await _linkRun.WaitAsync(TimeSpan.FromSeconds(10)); } catch (Exception) { }
                _linkCts.Dispose();
            }
            _desktop?.Dispose();
            _addinCts.Cancel();
            _desktopCts.Cancel();
            try { await Task.WhenAll(_desktopRun, _addinRun).WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _addinCts.Dispose();
            _desktopCts.Dispose();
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

    private static CancellationTokenSource Deadline() => new(TimeSpan.FromSeconds(30));

    private static void AssertSchema(JsonObject result, string schemaFile = "context-result.json")
    {
        var schemas = Path.Combine(ContractsDir(), "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var file in Directory.GetFiles(schemas, "*.json"))
            options.SchemaRegistry.Register(new Uri(baseUri, Path.GetFileName(file)), JsonSchema.FromText(File.ReadAllText(file)));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, schemaFile))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }

    private static void AssertState(JsonObject r, string state, string? hash, int? pid)
    {
        AssertSchema(r);
        Assert.Equal(state, r["state"]!.GetValue<string>());
        Assert.Equal(hash, r["adapterBuildHash"]?.GetValue<string>());
        Assert.Equal(pid, r["processId"]?.GetValue<int>());
    }

    private static async Task<Rig> StartAsync(string expectedHash, CancellationToken ct)
    {
        var rig = new Rig();
        try
        {
            rig.StartAddinServer();
            await rig.StartDesktopAsync(ct);
            await rig.StoreHandshakeAsync(expectedHash, ct);
            return rig;
        }
        catch
        {
            await rig.DisposeAsync();
            throw;
        }
    }

    [Fact]
    public async Task No_add_in_connected_is_NO_REVIT()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        AssertState(await rig.ContextAsync(d.Token), "NO_REVIT", null, null);
    }

    [Fact]
    public async Task Matching_hash_becomes_READY_with_the_identity_pid()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        rig.StartLink();
        AssertState(await rig.UntilStateAsync("READY", d.Token), "READY", AdapterHash, rig.Identity.ProcessId);
    }

    [Fact]
    public async Task Different_expected_hash_is_RESTART_REVIT_REQUIRED()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(OtherHash, d.Token);
        rig.StartLink();
        AssertState(await rig.UntilStateAsync("RESTART_REVIT_REQUIRED", d.Token), "RESTART_REVIT_REQUIRED", AdapterHash, rig.Identity.ProcessId);
    }

    [Fact]
    public async Task Cancelling_the_link_removes_the_session()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        rig.StartLink();
        AssertState(await rig.UntilStateAsync("READY", d.Token), "READY", AdapterHash, rig.Identity.ProcessId);
        await rig.StopLinkAsync();
        AssertState(await rig.UntilStateAsync("NO_REVIT", d.Token), "NO_REVIT", null, null);
    }

    [Fact]
    public async Task Link_reconnects_after_the_add_in_server_restarts()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        rig.StartLink();
        AssertState(await rig.UntilStateAsync("READY", d.Token), "READY", AdapterHash, rig.Identity.ProcessId);
        await rig.StopAddinServerAsync();
        AssertState(await rig.UntilStateAsync("NO_REVIT", d.Token), "NO_REVIT", null, null);
        rig.StartAddinServer();
        AssertState(await rig.UntilStateAsync("READY", d.Token), "READY", AdapterHash, rig.Identity.ProcessId);
    }

    private const string TitleSentinel = "TITLESENTINEL-Tòa nhà A";
    private const string OtherTitle = "Second model";
    private static readonly Guid CentralGuid = Guid.Parse("22222222-2222-4222-8222-222222222222");

    private static DocumentFacts Central(string title) => new()
    {
        IsWorkshared = true,
        WorksharingCentralGuid = CentralGuid,
        PathName = @"C:\models\a.rvt",
        Title = title,
    };

    private static DocumentFacts Unsaved(string title) => new() { Title = title };

    private static JsonObject Item(JsonObject list, string name) =>
        list["items"]!.AsArray().Select(i => i!.AsObject()).Single(i => i["displayName"]!.GetValue<string>() == name);

    [Fact]
    public async Task Tracker_documents_are_listed_with_session_epoch_and_active_flag()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        tracker.Upsert(2, Unsaved(OtherTitle));
        tracker.SetActive(2);
        rig.StartLink();

        var list = await rig.UntilListAsync(items => items.Count == 2, d.Token);

        Assert.Equal(DeviceId, list["deviceId"]!.GetValue<string>());
        Assert.Equal(2, list["items"]!.AsArray().Count);
        foreach (var node in list["items"]!.AsArray())
        {
            Assert.Equal(rig.Identity.SessionId.ToString("D"), node!["sessionId"]!.GetValue<string>());
            Assert.Equal(2025, node["revitMajor"]!.GetValue<int>());
            Assert.Equal(0, node["epoch"]!.GetValue<long>());
        }
        Assert.False(Item(list, TitleSentinel)["active"]!.GetValue<bool>());
        Assert.True(Item(list, OtherTitle)["active"]!.GetValue<bool>());
        // The sink really captures both pipes' logs, so the absence checks below are not vacuous.
        Assert.Contains("hello.ok", rig.LogText);
        Assert.DoesNotContain("TITLESENTINEL", rig.LogText);
        Assert.DoesNotContain(OtherTitle, rig.LogText);
        Assert.DoesNotContain(CentralGuid.ToString(), rig.LogText);
        foreach (var node in list["items"]!.AsArray())
            Assert.DoesNotContain(node!["documentKey"]!.GetValue<string>(), rig.LogText);
    }

    [Fact]
    public async Task MarkChanged_raises_the_epoch_in_the_next_listing()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        await rig.UntilListAsync(items => items.Count == 1, d.Token);

        tracker.MarkChanged(1);
        var list = await rig.UntilListAsync(items => items.Count == 1 && items[0]!["epoch"]!.GetValue<long>() >= 1, d.Token);

        Assert.Equal(1, Item(list, TitleSentinel)["epoch"]!.GetValue<long>());
        tracker.MarkChanged(1);
        list = await rig.UntilListAsync(items => items.Count == 1 && items[0]!["epoch"]!.GetValue<long>() >= 2, d.Token);
        Assert.Equal(2, Item(list, TitleSentinel)["epoch"]!.GetValue<long>());
    }

    [Fact]
    public async Task List_reappears_after_the_add_in_server_restarts_without_new_changes()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        tracker.MarkChanged(1);
        rig.StartLink();
        await rig.UntilListAsync(items => items.Count == 1, d.Token);

        await rig.StopAddinServerAsync();
        var gone = await rig.UntilListAsync(items => items.Count == 0, d.Token);
        Assert.Empty(gone["items"]!.AsArray());

        rig.StartAddinServer();
        var list = await rig.UntilListAsync(items => items.Count == 1, d.Token);

        var item = Item(list, TitleSentinel);
        Assert.Equal(rig.Identity.SessionId.ToString("D"), item["sessionId"]!.GetValue<string>());
        Assert.Equal(1, item["epoch"]!.GetValue<long>());
    }

    [Fact]
    public async Task Stopping_the_link_removes_the_session_and_its_items()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        await rig.UntilListAsync(items => items.Count == 1, d.Token);

        await rig.StopLinkAsync();
        var list = await rig.UntilListAsync(items => items.Count == 0, d.Token);

        Assert.Empty(list["items"]!.AsArray());
    }

    [Fact]
    public async Task Without_a_device_credential_listing_is_DEVICE_NOT_ENROLLED()
    {
        using var d = Deadline();
        var rig = new Rig();
        await using var _ = rig;
        rig.StartAddinServer();
        await rig.StartDesktopAsync(d.Token, enrolled: false);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        // The documents are in the agent store, so the refusal comes from the missing credential, not an empty list.
        await rig.UntilStoredDocumentsAsync(1, d.Token);

        var reply = await rig.ListRawAsync(d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("DEVICE_NOT_ENROLLED", reply["error"]!["code"]!.GetValue<string>());
        Assert.DoesNotContain("TITLESENTINEL", reply.ToJsonString());
    }

    private const string BindingId = "33333333-3333-4333-8333-333333333333";

    private static JsonArray BindingFor(string kind, string key) =>
        new(new JsonObject { ["bindingId"] = BindingId, ["identityKind"] = kind, ["documentKey"] = key });

    /// <summary>Reads the stored (kind, key) of the single listed document.</summary>
    private static async Task<(string Kind, string Key)> StoredKeyAsync(Rig rig, CancellationToken ct)
    {
        var list = await rig.UntilListAsync(items => items.Count == 1, ct);
        var item = list["items"]!.AsArray().Single()!.AsObject();
        return (item["identityKind"]!.GetValue<string>(), item["documentKey"]!.GetValue<string>());
    }

    private static void AssertLogClean(Rig rig, string key)
    {
        Assert.Contains("hello.ok", rig.LogText);
        Assert.DoesNotContain(BindingId, rig.LogText);
        Assert.DoesNotContain(key, rig.LogText);
    }

    [Fact]
    public async Task A_CENTRAL_document_with_a_binding_gives_one_context()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        var (kind, key) = await StoredKeyAsync(rig, d.Token);
        Assert.Equal("CENTRAL", kind);

        await rig.PushBindingsAsync(BindingFor(kind, key), d.Token);
        var result = await rig.UntilContextsAsync(n => n == 1, d.Token);

        AssertSchema(result);
        Assert.Equal("READY", result["state"]!.GetValue<string>());
        var contexts = result["contexts"]!.AsArray();
        var context = Assert.Single(contexts)!.AsObject();
        Assert.Equal(BindingId, context["bindingId"]!.GetValue<string>());
        Assert.Equal(rig.Identity.SessionId.ToString("D"), context["sessionId"]!.GetValue<string>());
        Assert.Equal(key, context["documentKey"]!.GetValue<string>());
        Assert.Equal(0, context["epoch"]!.GetValue<long>());
        Assert.Equal(rig.Identity.RevitBuild, context["revitBuild"]!.GetValue<string>());
        AssertLogClean(rig, key);
    }

    [Fact]
    public async Task The_epoch_is_carried_into_the_context()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        var (kind, key) = await StoredKeyAsync(rig, d.Token);
        await rig.PushBindingsAsync(BindingFor(kind, key), d.Token);
        var initial = await rig.UntilContextsAsync(n => n == 1, d.Token);
        Assert.Equal(0, Assert.Single(initial["contexts"]!.AsArray())!["epoch"]!.GetValue<long>());

        tracker.MarkChanged(1);
        var until = DateTime.UtcNow + Wait;
        JsonObject result;
        while (true)
        {
            result = await rig.ContextAsync(d.Token);
            var cs = result["contexts"]!.AsArray();
            if ((cs.Count == 1 && cs[0]!["epoch"]!.GetValue<long>() >= 1) || DateTime.UtcNow > until) break;
            await Task.Delay(25, d.Token);
        }

        Assert.Equal(1, Assert.Single(result["contexts"]!.AsArray())!["epoch"]!.GetValue<long>());
        AssertLogClean(rig, key);
    }

    [Fact]
    public async Task Without_a_binding_or_with_an_empty_push_there_is_no_context()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        var (kind, key) = await StoredKeyAsync(rig, d.Token);
        AssertState(await rig.UntilStateAsync("READY", d.Token), "READY", AdapterHash, rig.Identity.ProcessId);

        var before = await rig.ContextAsync(d.Token);
        AssertState(before, "READY", AdapterHash, rig.Identity.ProcessId);
        Assert.Empty(before["contexts"]!.AsArray());

        await rig.PushBindingsAsync(BindingFor(kind, key), d.Token);
        var bound = await rig.UntilContextsAsync(n => n == 1, d.Token);
        Assert.Equal(BindingId, Assert.Single(bound["contexts"]!.AsArray())!["bindingId"]!.GetValue<string>());
        await rig.PushBindingsAsync(new JsonArray(), d.Token);
        var after = await rig.UntilContextsAsync(n => n == 0, d.Token);

        AssertState(after, "READY", AdapterHash, rig.Identity.ProcessId);
        Assert.Empty(after["contexts"]!.AsArray());
        AssertLogClean(rig, key);
    }

    [Fact]
    public async Task A_hash_mismatch_blocks_matching()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(OtherHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Central(TitleSentinel));
        rig.StartLink();
        var (kind, key) = await StoredKeyAsync(rig, d.Token);
        await rig.PushBindingsAsync(BindingFor(kind, key), d.Token);

        var result = await rig.UntilStateAsync("RESTART_REVIT_REQUIRED", d.Token);

        AssertState(result, "RESTART_REVIT_REQUIRED", AdapterHash, rig.Identity.ProcessId);
        Assert.Empty(result["contexts"]!.AsArray());
        AssertLogClean(rig, key);
    }

    [Fact]
    public async Task An_unsaved_document_is_never_matched()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(AdapterHash, d.Token);
        var tracker = rig.CreateTracker();
        tracker.Upsert(1, Unsaved(OtherTitle));
        rig.StartLink();
        var (kind, key) = await StoredKeyAsync(rig, d.Token);
        Assert.Equal("SESSION_ONLY", kind);
        await rig.PushBindingsAsync(BindingFor(kind, key), d.Token);

        var result = await rig.UntilStateAsync("READY", d.Token);

        AssertState(result, "READY", AdapterHash, rig.Identity.ProcessId);
        Assert.Empty(result["contexts"]!.AsArray());
        AssertLogClean(rig, key);
    }
}
