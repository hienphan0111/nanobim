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
using Xunit;
using AgentFrameCodec = agent::NanoBIM.Agent.Channel.FrameCodec;
using AgentPipeNames = agent::NanoBIM.Agent.Identity.PipeNames;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>AdapterLink (add-in Core) against the real agent add-in PipeServer, observed through local.localContext.</summary>
public class AgentEndToEndTests
{
    private const string Project = "11111111-1111-4111-8111-111111111111";
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";
    private static readonly string AgentHash = new('b', 64);
    private static readonly string AdapterHash = new('c', 64);
    private static readonly string OtherHash = new('d', 64);
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(5);

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class NullLog : IAdapterLog
    {
        public void Write(string level, string name, string? detail) { }
    }

    private sealed class Rig : IAsyncDisposable
    {
        private readonly CancellationTokenSource _cts = new();
        private readonly string _sid = $"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}";
        private readonly string _desktopName = AgentPipeNames.PipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
        private readonly IChannelLog _log = new JsonLineChannelLog(TextWriter.Null);
        private readonly AdapterSessionRegistry _sessions = new();
        private readonly List<Task> _runs = new();
        private readonly CancellationTokenSource _desktopCts = new();
        private CancellationTokenSource _addinCts = new();
        private Task _addinRun = Task.CompletedTask;
        private NamedPipeClientStream? _desktop;
        private long _id = 1;

        public AdapterIdentity Identity { get; } = AdapterIdentity.Create("2025", "25.0.0.1", Environment.ProcessId, Guid.NewGuid(), AdapterHash);
        public AdapterLink Link { get; }
        private CancellationTokenSource? _linkCts;
        private Task _linkRun = Task.CompletedTask;

        public Rig()
        {
            Link = new AdapterLink(Identity, () => _sid, new NamedPipeConnector(), TimeProvider.System, new NullLog(),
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
            _addinCts = new CancellationTokenSource();
            var methods = new MethodRegistry();
            PingMethod.Register(methods);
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
            _linkRun = Link.RunAsync(_linkCts.Token);
        }

        public async Task StopLinkAsync()
        {
            _linkCts!.Cancel();
            await _linkRun.WaitAsync(TimeSpan.FromSeconds(10));
        }

        public async Task StartDesktopAsync(CancellationToken ct)
        {
            var methods = new MethodRegistry();
            var credentials = new DeviceCredentialStore();
            credentials.Set(new DeviceCredentialStore.Credential(Guid.Parse(DeviceId), "TOKEN", "2026-11-25T00:00:00Z"));
            LocalContextMethods.Register(methods, new FixedHash(AgentHash), credentials, new LocalHandshakeStore(), _sessions, TimeProvider.System);
            var connection = new ChannelConnection(new HelloHandler(new FixedHash(DesktopAgentHash), new SkippedPeerProcessCheck()), methods, _log);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), connection, _log);
            _runs.Add(server.RunAsync(_desktopName, _desktopCts.Token));
            _desktop = new NamedPipeClientStream(".", _desktopName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await _desktop.ConnectAsync(ct);
            var hello = HelloExample();
            hello["requestedCapabilities"] = new JsonArray(LocalContextMethods.HandshakeName, LocalContextMethods.ContextName);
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

        public async ValueTask DisposeAsync()
        {
            if (_linkCts is not null)
            {
                _linkCts.Cancel();
                try { await _linkRun.WaitAsync(TimeSpan.FromSeconds(10)); } catch (Exception) { }
                _linkCts.Dispose();
            }
            _desktop?.Dispose();
            _addinCts.Cancel();
            _desktopCts.Cancel();
            try { await Task.WhenAll(_runs.Append(_addinRun)).WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _addinCts.Dispose();
            _desktopCts.Dispose();
        }
    }

    private static JsonObject Ok(JsonObject reply)
    {
        Assert.True(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["result"]!.AsObject();
    }

    // The desktop hello example expects this agent build hash.
    private const string DesktopAgentHash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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

    private static void AssertSchema(JsonObject result)
    {
        var schemas = Path.Combine(ContractsDir(), "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var file in Directory.GetFiles(schemas, "*.json"))
            options.SchemaRegistry.Register(new Uri(baseUri, Path.GetFileName(file)), JsonSchema.FromText(File.ReadAllText(file)));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "context-result.json"))).Evaluate(result, options);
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
}
