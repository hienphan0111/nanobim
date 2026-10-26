using System.IO.Pipes;
using System.Text.Json;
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

public class DeviceCredentialMethodsTests
{
    private const string DeviceId = "00000000-0000-4000-8000-0000000000d1";

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class SyncWriter : StringWriter
    {
        private readonly object _gate = new();
        public override void WriteLine(string? value) { lock (_gate) base.WriteLine(value); }
        public override void Write(string? value) { lock (_gate) base.Write(value); }
        public override string ToString() { lock (_gate) return base.ToString(); }
    }

    private static JsonObject Request(long id, string method, JsonNode? payload) =>
        new() { ["method"] = method, ["payload"] = payload, ["requestId"] = id };

    private static JsonObject Valid(string token = "tok", string deviceId = DeviceId) =>
        new() { ["deviceId"] = deviceId, ["token"] = token, ["expiresAt"] = "2026-11-25T00:00:00Z" };

    private static JsonObject Hello(params string[] caps)
    {
        var hello = Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray(caps.Select(c => (JsonNode)JsonValue.Create(c)!).ToArray());
        return hello;
    }

    private sealed class Harness : IAsyncDisposable
    {
        public DeviceCredentialStore Store { get; } = new();
        public SyncWriter LogText { get; } = new();
        public NamedPipeClientStream Client { get; private set; } = null!;
        public List<string> Frames { get; } = new();
        private readonly CancellationTokenSource _cts = new();
        private Task _run = Task.CompletedTask;

        public static async Task<Harness> StartAsync(CancellationToken ct, string? boomSentinel = null)
        {
            var h = new Harness();
            var name = PipeNames.PipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
            var log = new JsonLineChannelLog(h.LogText);
            var registry = new MethodRegistry();
            PingMethod.Register(registry);
            DeviceCredentialMethods.Register(registry, h.Store);
            if (boomSentinel is not null)
            {
                registry.Register("test.boom", (_, _) => throw new InvalidOperationException(boomSentinel));
            }
            var hello = new HelloHandler(new FixedHash(Fixtures.ExpectedHash), new SkippedPeerProcessCheck());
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
            var r = await CallAsync(Request(1, "channel.hello", Hello(caps)), ct);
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

    private static JsonObject GoldenPayload()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(
            Fixtures.ContractsDir, "examples", "agent-channel", "set-device-credential-request.frame.json")));
        return JsonNode.Parse(doc.RootElement.GetProperty("json").GetProperty("payload").GetRawText())!.AsObject();
    }

    [Fact]
    public void Set_then_TryGet_returns_value_and_second_set_replaces()
    {
        var store = new DeviceCredentialStore();
        Assert.False(store.TryGet(out _));
        var a = new DeviceCredentialStore.Credential(Guid.NewGuid(), "a", "2026-11-25T00:00:00Z");
        var b = new DeviceCredentialStore.Credential(Guid.NewGuid(), "b", "2026-12-25T00:00:00Z");
        store.Set(a);
        Assert.True(store.TryGet(out var got));
        Assert.Same(a, got);
        store.Set(b);
        Assert.True(store.TryGet(out got));
        Assert.Same(b, got);
        store.Clear();
        Assert.False(store.TryGet(out _));
    }

    [Fact]
    public async Task Concurrent_sets_leave_exactly_one_submitted_value()
    {
        var store = new DeviceCredentialStore();
        var all = Enumerable.Range(0, 50)
            .Select(i => new DeviceCredentialStore.Credential(Guid.NewGuid(), $"t{i}", $"2026-11-{i % 28 + 1:00}T00:00:00Z"))
            .ToArray();
        await Task.WhenAll(all.Select(c => Task.Run(() => store.Set(c))));
        Assert.True(store.TryGet(out var got));
        Assert.Single(all, c => ReferenceEquals(c, got));
    }

    [Fact]
    public void ToString_never_contains_token()
    {
        var store = new DeviceCredentialStore();
        var c = new DeviceCredentialStore.Credential(Guid.NewGuid(), "SENTINEL-xyz", "2026-11-25T00:00:00Z");
        store.Set(c);
        Assert.DoesNotContain("SENTINEL-xyz", c.ToString());
        Assert.DoesNotContain("SENTINEL-xyz", store.ToString());
        Assert.DoesNotContain("SENTINEL-xyz", $"{c}");
    }

    [Fact]
    public async Task Golden_set_frame_stores_value_and_replies_empty_result()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName);
        var reply = await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, GoldenPayload()), d.Token);
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Empty(reply["result"]!.AsObject());
        Assert.True(h.Store.TryGet(out var c));
        Assert.Equal(Guid.Parse(DeviceId), c.DeviceId);
        Assert.Equal("PLACEHOLDER-DEVICE-TOKEN", c.Token);
        Assert.Equal("2026-11-25T00:00:00Z", c.ExpiresAt);
    }

    [Fact]
    public async Task Expired_expiresAt_is_still_accepted()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName);
        var p = Valid();
        p["expiresAt"] = "2000-01-01T00:00:00Z";
        Assert.True((await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, p), d.Token))["ok"]!.GetValue<bool>());
        Assert.True(h.Store.TryGet(out _));
    }

    [Theory]
    [InlineData("a")]
    [InlineData("\U0001F512")]
    public async Task Token_at_4096_unicode_characters_is_accepted(string character)
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName);
        var token = string.Concat(Enumerable.Repeat(character, 4096));
        var reply = await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, Valid(token)), d.Token);
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.True(h.Store.TryGet(out var credential));
        Assert.Equal(token, credential.Token);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("\"invalid\"")]
    [InlineData("1")]
    [InlineData("{\"extra\":true}")]
    public async Task Invalid_clear_payload_is_rejected_without_removing_credential(string json)
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName);
        await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, Valid()), d.Token);
        Assert.True(h.Store.TryGet(out var original));
        var reply = await h.CallAsync(Request(3, DeviceCredentialMethods.ClearName, JsonNode.Parse(json)), d.Token);
        Assert.False(reply["ok"]!.GetValue<bool>());
        Assert.Equal("INVALID_REQUEST", reply["error"]!["code"]!.GetValue<string>());
        Assert.True(h.Store.TryGet(out var current));
        Assert.Same(original, current);
    }

    [Fact]
    public async Task Clear_on_empty_store_returns_empty_result_and_clear_removes_value()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName);
        var empty = await h.CallAsync(Request(2, DeviceCredentialMethods.ClearName, new JsonObject()), d.Token);
        Assert.True(empty["ok"]!.GetValue<bool>());
        Assert.Empty(empty["result"]!.AsObject());
        await h.CallAsync(Request(3, DeviceCredentialMethods.SetName, Valid()), d.Token);
        Assert.True(h.Store.TryGet(out _));
        var cleared = await h.CallAsync(Request(4, DeviceCredentialMethods.ClearName, new JsonObject()), d.Token);
        Assert.Empty(cleared["result"]!.AsObject());
        Assert.False(h.Store.TryGet(out _));
    }

    [Fact]
    public async Task Hello_acks_only_requested_capabilities()
    {
        using var d = Deadline();
        await using (var all = await Harness.StartAsync(d.Token))
        {
            var ack = await all.CallAsync(Request(1, "channel.hello",
                Hello("agent.ping", DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName)), d.Token);
            Assert.Equal(
                new[] { "agent.ping", DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName },
                ack["result"]!["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()));
        }
        await using var only = await Harness.StartAsync(d.Token);
        var ack2 = await only.CallAsync(Request(1, "channel.hello", Hello("agent.ping")), d.Token);
        Assert.Equal(new[] { "agent.ping" }, ack2["result"]!["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()));
    }

    [Fact]
    public async Task Set_before_hello_is_rejected_by_the_hello_gate()
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        var reply = await h.CallAsync(Request(1, DeviceCredentialMethods.SetName, Valid()), d.Token);
        Assert.Equal("CHANNEL_HELLO_REQUIRED", reply["error"]!["code"]!.GetValue<string>());
        Assert.False(h.Store.TryGet(out _));
    }

    public static IEnumerable<object?[]> InvalidPayloads()
    {
        yield return new object?[] { "empty token", Valid("") };
        yield return new object?[] { "4097 token", Valid(new string('a', 4097)) };
        yield return new object?[] { "4097 unicode token", Valid(string.Concat(Enumerable.Repeat("\U0001F512", 4097))) };
        yield return new object?[] { "bad deviceId", Valid("tok", "x") };
        yield return new object?[] { "braced deviceId", Valid("tok", "{" + DeviceId + "}") };
        var extra = Valid(); extra["extra"] = 1;
        yield return new object?[] { "extra property", extra };
        var noExp = Valid(); noExp.Remove("expiresAt");
        yield return new object?[] { "missing expiresAt", noExp };
        var badExp = Valid(); badExp["expiresAt"] = "tomorrow";
        yield return new object?[] { "bad expiresAt", badExp };
        var trailingNewline = Valid(); trailingNewline["expiresAt"] = "2026-11-25T00:00:00Z\n";
        yield return new object?[] { "expiresAt trailing newline", trailingNewline };
        var numToken = Valid(); numToken["token"] = 5;
        yield return new object?[] { "numeric token", numToken };
        yield return new object?[] { "null payload", null };
        yield return new object?[] { "array payload", new JsonArray() };
    }

    [Theory]
    [MemberData(nameof(InvalidPayloads))]
    public async Task Invalid_payload_gets_error_reply_and_store_is_unchanged(string _, JsonNode? payload)
    {
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName);
        await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, Valid("keep")), d.Token);
        var reply = await h.CallAsync(Request(3, DeviceCredentialMethods.SetName, payload), d.Token);
        Assert.False(reply["ok"]!.GetValue<bool>());
        Assert.Equal("INVALID_REQUEST", reply["error"]!["code"]!.GetValue<string>());
        Assert.True(h.Store.TryGet(out var c));
        Assert.Equal("keep", c.Token);
    }

    [Fact]
    public async Task Token_sentinel_never_reaches_logs_or_replies()
    {
        var sentinel = $"SENTINEL-{Guid.NewGuid()}";
        using var d = Deadline();
        await using var h = await Harness.StartAsync(d.Token, boomSentinel: sentinel);
        await h.HelloAsync(d.Token, DeviceCredentialMethods.SetName, DeviceCredentialMethods.ClearName, "test.boom");
        await h.CallAsync(Request(2, DeviceCredentialMethods.SetName, Valid(sentinel)), d.Token);
        await h.CallAsync(Request(3, DeviceCredentialMethods.SetName, Valid(sentinel, "x")), d.Token);
        await h.CallAsync(Request(4, DeviceCredentialMethods.ClearName, new JsonObject()), d.Token);
        var boom = await h.CallAsync(Request(5, "test.boom", new JsonObject()), d.Token);
        Assert.Equal("INTERNAL", boom["error"]!["code"]!.GetValue<string>());
        // The agent's stderr sink is the IChannelLog writer (JsonLineChannelLog over Console.Error in Program).
        Assert.DoesNotContain(sentinel, h.LogText.ToString());
        Assert.All(h.Frames, f => Assert.DoesNotContain(sentinel, f));
    }
}
