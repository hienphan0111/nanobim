using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class ProjectBindingsMethodsTests
{
    private const string P = "00000000-0000-4000-8000-0000000000a1";
    private const string B1 = "00000000-0000-4000-8000-0000000000b1";
    private const string B2 = "00000000-0000-4000-8000-0000000000b2";

    private sealed class FixedHash(string hash) : IBuildHashProvider { public string BuildHash { get; } = hash; }

    private sealed class SyncWriter : StringWriter
    {
        private readonly object _gate = new();
        public override void WriteLine(string? value) { lock (_gate) base.WriteLine(value); }
        public override void Write(string? value) { lock (_gate) base.Write(value); }
        public override string ToString() { lock (_gate) return base.ToString(); }
    }

    private static JsonObject Request(long id, string method, JsonNode? payload) =>
        new() { ["method"] = method, ["payload"] = payload, ["requestId"] = id };

    private static JsonObject Item(string id = B1, string kind = "CLOUD", string key = "doc-1") =>
        new() { ["bindingId"] = id, ["identityKind"] = kind, ["documentKey"] = key };

    private static JsonObject Payload(string project = P, params JsonObject[] items) =>
        new() { ["projectId"] = project, ["bindings"] = new JsonArray(items.Select(i => (JsonNode)i).ToArray()) };

    private sealed class Harness : IAsyncDisposable
    {
        public ProjectBindingStore Store { get; } = new();
        public SyncWriter LogText { get; } = new();
        public NamedPipeClientStream Client { get; private set; } = null!;
        public List<string> Frames { get; } = new();
        private readonly CancellationTokenSource _cts = new();
        private Task _run = Task.CompletedTask;

        public static async Task<Harness> StartAsync(CancellationToken ct, bool desktop = true)
        {
            var h = new Harness();
            var name = PipeNames.PipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
            var log = new JsonLineChannelLog(h.LogText);
            var hash = new FixedHash(Fixtures.ExpectedHash);
            var sessions = new AdapterSessionRegistry();
            var registry = desktop
                ? Program.BuildDesktopRegistry(hash, new DeviceCredentialStore(), new LocalHandshakeStore(), h.Store, sessions, TimeProvider.System)
                : Program.BuildAddinRegistry(sessions);
            IHelloHandler hello = desktop
                ? new HelloHandler(hash, new SkippedPeerProcessCheck())
                : new AdapterHelloHandler(hash, new SkippedPeerProcessCheck(), sessions);
            var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), new ChannelConnection(hello, registry, log), log);
            h._run = server.RunAsync(name, h._cts.Token);
            h.Client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
            await h.Client.ConnectAsync(ct);
            return h;
        }

        public async Task<JsonObject> CallAsync(JsonObject request, CancellationToken ct)
        {
            await FrameCodec.WriteAsync(Client, request, ct);
            var reply = (await FrameCodec.ReadAsync(Client, ct))!;
            Frames.Add(reply.ToJsonString());
            return reply;
        }

        public async Task HelloAsync(CancellationToken ct, params string[] caps)
        {
            var hello = Fixtures.HelloExample();
            hello["requestedCapabilities"] = new JsonArray(caps.Select(c => (JsonNode)JsonValue.Create(c)!).ToArray());
            var r = await CallAsync(Request(1, "channel.hello", hello), ct);
            Assert.True(r["ok"]!.GetValue<bool>(), r.ToJsonString());
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            _cts.Cancel();
            try { await _run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
            _cts.Dispose();
        }
    }


    private static CancellationTokenSource Deadline() => new(TimeSpan.FromSeconds(20));

    [Fact]
    public async Task Valid_set_replies_empty_and_stores_exactly_the_list()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, ProjectBindingsMethods.Name);
        var reply = await h.CallAsync(Request(2, ProjectBindingsMethods.Name, Payload(P, Item(B1, "CLOUD", "a"), Item(B2, "CENTRAL", "a"))), d.Token);
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Empty(reply["result"]!.AsObject());
        Assert.True(h.Store.TryGet(Guid.Parse(P), out var got));
        Assert.Equal(new[] { new ProjectBinding(Guid.Parse(B1), "CLOUD", "a"), new ProjectBinding(Guid.Parse(B2), "CENTRAL", "a") }, got);
    }

    [Fact]
    public async Task Second_set_replaces_and_empty_clears()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, ProjectBindingsMethods.Name);
        await h.CallAsync(Request(2, ProjectBindingsMethods.Name, Payload(P, Item(B1))), d.Token);
        await h.CallAsync(Request(3, ProjectBindingsMethods.Name, Payload(P, Item(B2, "STANDALONE", "z"))), d.Token);
        Assert.True(h.Store.TryGet(Guid.Parse(P), out var got));
        Assert.Equal(new[] { new ProjectBinding(Guid.Parse(B2), "STANDALONE", "z") }, got);
        var r = await h.CallAsync(Request(4, ProjectBindingsMethods.Name, Payload(P)), d.Token);
        Assert.True(r["ok"]!.GetValue<bool>());
        Assert.False(h.Store.TryGet(Guid.Parse(P), out _));
    }

    public static IEnumerable<object[]> Invalid()
    {
        static object[] C(string name, Func<JsonNode?> f) => new object[] { name, f };
        yield return C("missing-key", () => new JsonObject { ["projectId"] = P });
        yield return C("extra-key", () => { var p = Payload(P, Item()); p["x"] = 1; return p; });
        yield return C("upper-project", () => Payload(P, Item()).Also(p => p["projectId"] = "00000000-0000-4000-8000-0000000000A1"));
        yield return C("braced-project", () => Payload("{" + P + "}", Item()));
        yield return C("upper-binding", () => Payload(P, Item("00000000-0000-4000-8000-0000000000B1")));
        yield return C("braced-binding", () => Payload(P, Item("{" + B1 + "}")));
        yield return C("non-array-bindings", () => Payload(P).Also(p => p["bindings"] = new JsonObject()));
        yield return C("non-object-item", () => Payload(P).Also(p => p["bindings"] = new JsonArray(1)));
        yield return C("null-key", () => Payload(P, Item().Also(i => i["documentKey"] = null)));
        yield return C("non-string-key", () => Payload(P, Item().Also(i => i["documentKey"] = 1)));
        yield return C("invalid-second-item", () => Payload(P, Item(B1), Item(B2, key: "")));
        yield return C("1001-bindings", () => Payload(P, Enumerable.Range(0, 1001).Select(i => Item(new Guid(i + 1, 0, 0, new byte[8]).ToString("D"), "CLOUD", $"k{i}")).ToArray()));
        yield return C("empty-key", () => Payload(P, Item(key: "")));
        yield return C("513-key", () => Payload(P, Item(key: new string('x', 513))));
        yield return C("unknown-kind", () => Payload(P, Item(kind: "NOPE")));
        yield return C("lowercase-kind", () => Payload(P, Item(kind: "cloud")));
        yield return C("item-extra-key", () => { var i = Item(); i["x"] = 1; return Payload(P, i); });
        yield return C("item-missing-key", () => { var i = Item(); i.Remove("documentKey"); return Payload(P, i); });
        yield return C("dup-binding-id", () => Payload(P, Item(B1, "CLOUD", "a"), Item(B1, "CLOUD", "b")));
        yield return C("dup-kind-key", () => Payload(P, Item(B1, "CLOUD", "a"), Item(B2, "CLOUD", "a")));
        yield return C("array-payload", () => new JsonArray());
        yield return C("string-payload", () => JsonValue.Create("x"));
        yield return C("null-payload", () => null);
    }

    [Theory]
    [MemberData(nameof(Invalid))]
    public async Task Invalid_payload_gives_INVALID_REQUEST_and_leaves_store_unchanged(string caseName, Func<JsonNode?> payload)
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, ProjectBindingsMethods.Name);
        var keep = new[] { new ProjectBinding(Guid.Parse(B2), "CLOUD", "keep") };
        h.Store.Replace(Guid.Parse(P), keep);
        var reply = await h.CallAsync(Request(2, ProjectBindingsMethods.Name, payload()), d.Token);
        Assert.False(reply["ok"]!.GetValue<bool>(), caseName);
        Assert.Equal("INVALID_REQUEST", reply["error"]!["code"]!.GetValue<string>());
        Assert.True(h.Store.TryGet(Guid.Parse(P), out var got));
        Assert.Equal(keep, got);
        Assert.True(h.Store.TryGet(Guid.Parse(P), out _));
    }

    [Fact]
    public async Task Boundary_sizes_are_accepted()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, ProjectBindingsMethods.Name);
        var items = Enumerable.Range(0, 1000).Select(i => Item(new Guid(i + 1, 0, 0, new byte[8]).ToString("D"), "CLOUD", i == 0 ? new string('x', 512) : $"k{i}")).ToArray();
        var reply = await h.CallAsync(Request(2, ProjectBindingsMethods.Name, Payload(P, items)), d.Token);
        Assert.True(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.True(h.Store.TryGet(Guid.Parse(P), out var got));
        Assert.Equal(1000, got.Count);
    }

    [Fact]
    public async Task Hello_ack_grants_capability_only_when_requested()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        var hello = Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray(JsonValue.Create("agent.ping"));
        var r = await h.CallAsync(Request(1, "channel.hello", hello), d.Token);
        Assert.DoesNotContain(r["result"]!["capabilities"]!.AsArray(), c => c!.GetValue<string>() == ProjectBindingsMethods.Name);

        await using var h2 = await Harness.StartAsync(d.Token);
        var hello2 = Fixtures.HelloExample();
        hello2["requestedCapabilities"] = new JsonArray(JsonValue.Create(ProjectBindingsMethods.Name));
        var r2 = await h2.CallAsync(Request(1, "channel.hello", hello2), d.Token);
        Assert.Contains(r2["result"]!["capabilities"]!.AsArray(), c => c!.GetValue<string>() == ProjectBindingsMethods.Name);
    }

    [Fact]
    public void Only_the_desktop_registry_serves_the_method()
    {
        var sessions = new AdapterSessionRegistry();
        var desktop = Program.BuildDesktopRegistry(new FixedHash(Fixtures.ExpectedHash), new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), sessions, TimeProvider.System);
        Assert.True(desktop.TryGet(ProjectBindingsMethods.Name, out _));
        Assert.False(Program.BuildAddinRegistry(sessions).TryGet(ProjectBindingsMethods.Name, out _));
    }

    [Fact]
    public async Task Addin_pipe_returns_METHOD_NOT_FOUND()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token, desktop: false);
        var hello = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "examples", "addin-channel-hello.json")));
        var ack = await h.CallAsync(Request(1, "channel.hello", hello), d.Token);
        Assert.True(ack["ok"]!.GetValue<bool>());
        var reply = await h.CallAsync(Request(2, ProjectBindingsMethods.Name, Payload(P, Item())), d.Token);
        Assert.False(reply["ok"]!.GetValue<bool>());
        Assert.Equal("METHOD_NOT_FOUND", reply["error"]!["code"]!.GetValue<string>());
        Assert.False(h.Store.TryGet(Guid.Parse(P), out _));
    }

    [Fact]
    public async Task Binding_sentinels_never_reach_logs_replies_or_exceptions()
    {
        var sentinel = $"SENTINEL-{Guid.NewGuid()}";
        var badId = "BAD-" + sentinel;
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, ProjectBindingsMethods.Name);
        await h.CallAsync(Request(2, ProjectBindingsMethods.Name, Payload(P, Item(B1, "CLOUD", sentinel))), d.Token);
        await h.CallAsync(Request(3, ProjectBindingsMethods.Name, Payload(P, Item(badId, "CLOUD", sentinel))), d.Token);
        await h.CallAsync(Request(4, ProjectBindingsMethods.Name, Payload(P, Item(B1, "CLOUD", sentinel), Item(B2, "CLOUD", sentinel))), d.Token);
        var ex = Assert.Throws<InvalidPayloadException>(() => ParseViaRegistry(Payload(P, Item(badId, "CLOUD", sentinel))));
        foreach (var value in new[] { sentinel, B1, B2 })
        {
            Assert.DoesNotContain(value, h.LogText.ToString());
            Assert.All(h.Frames, f => Assert.DoesNotContain(value, f));
            Assert.DoesNotContain(value, ex.ToString());
        }
    }

    private static void ParseViaRegistry(JsonNode payload)
    {
        var registry = new MethodRegistry();
        ProjectBindingsMethods.Register(registry, new ProjectBindingStore());
        Assert.True(registry.TryGet(ProjectBindingsMethods.Name, out var reg));
        reg!.Handler(payload, null!, CancellationToken.None).AsTask().GetAwaiter().GetResult();
    }
}

internal static class JsonExt
{
    public static T Also<T>(this T value, Action<T> act) { act(value); return value; }
}
