using System.Text.Json.Nodes;
using Json.Schema;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Methods;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class OpenDocumentsMethodsTests
{
    private static readonly Guid Device = Guid.Parse("00000000-0000-4000-8000-0000000000d1");

    private static AdapterSession S(int n, int major = 2025) =>
        new(new Guid(n, 0, 0, new byte[8]), 100 + n, major, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch);

    private static OpenDocument D(string key, string name) => new(key, "STANDALONE", name, 3, false);

    private static (MethodRegistry M, AdapterSessionRegistry S) Setup(bool enroll = true)
    {
        var creds = new DeviceCredentialStore();
        if (enroll) creds.Set(new DeviceCredentialStore.Credential(Device, "TOKEN", "2026-11-25T00:00:00Z"));
        var sessions = new AdapterSessionRegistry();
        var m = new MethodRegistry();
        OpenDocumentsMethods.Register(m, creds, sessions);
        return (m, sessions);
    }

    private static async Task<JsonNode?> Call(MethodRegistry m, JsonNode? payload)
    {
        Assert.True(m.TryGet(OpenDocumentsMethods.Name, out var r));
        return await r.Handler(payload, new ConnectionContext("x"), CancellationToken.None);
    }

    private static async Task<string> Code(MethodRegistry m, JsonNode? payload)
    {
        try { await Call(m, payload); }
        catch (InvalidPayloadException) { return "INVALID_REQUEST"; }
        catch (ChannelErrorException e) { return e.Code; }
        return "OK";
    }

    [Fact]
    public async Task Not_enrolled_is_DEVICE_NOT_ENROLLED_even_with_sessions()
    {
        var (m, s) = Setup(enroll: false);
        s.TryAdd("a", S(1));
        Assert.Equal("DEVICE_NOT_ENROLLED", await Code(m, new JsonObject()));
    }

    [Fact]
    public async Task Payload_other_than_empty_object_is_INVALID_REQUEST()
    {
        var (m, _) = Setup();
        Assert.Equal("INVALID_REQUEST", await Code(m, new JsonObject { ["x"] = 1 }));
        Assert.Equal("INVALID_REQUEST", await Code(m, null));
        Assert.Equal("INVALID_REQUEST", await Code(m, new JsonArray()));
    }

    [Fact]
    public async Task Orders_by_session_then_title_and_drops_closed_sessions()
    {
        var (m, s) = Setup();
        s.TryAdd("a", S(1, 2022));
        s.TryAdd("b", S(2, 2099));
        s.TryReplaceDocuments("b", new[] { D("k1", "Alpha") });
        s.TryReplaceDocuments("a", new[] { D("k3", "Zed"), D("k2", "Beta"), D("k1", "Beta") });
        s.TryAdd("c", S(3));
        var r = (await Call(m, new JsonObject()))!.AsObject();
        Assert.Equal(Device.ToString("D"), r["deviceId"]!.GetValue<string>());
        var items = r["items"]!.AsArray();
        Assert.Equal(new[] { "k1", "k2", "k3", "k1" }, items.Select(i => i!["documentKey"]!.GetValue<string>()));
        Assert.Equal(new[] { 2022, 2022, 2022, 2099 }, items.Select(i => i!["revitMajor"]!.GetValue<int>()));
        Assert.Equal(S(2).SessionId.ToString("D"), items[3]!["sessionId"]!.GetValue<string>());
        Validate(r);

        s.Remove("a");
        var after = (await Call(m, new JsonObject()))!["items"]!.AsArray();
        Assert.Single(after);
    }

    [Fact]
    public async Task ActiveView_is_emitted_as_stored_and_omitted_when_absent()
    {
        var (m, s) = Setup();
        s.TryAdd("a", S(1));
        s.TryReplaceDocuments("a", new[]
        {
            new OpenDocument("k1", "STANDALONE", "A", 3, true, new ActiveView("u-1", "Level 1", "FloorPlan")),
            new OpenDocument("k2", "STANDALONE", "B", 3, false),
        });
        var r = (await Call(m, new JsonObject()))!.AsObject();
        var items = r["items"]!.AsArray();
        Assert.Equal("""{"uniqueId":"u-1","name":"Level 1","viewType":"FloorPlan"}""", items[0]!["activeView"]!.ToJsonString());
        Assert.False(items[1]!.AsObject().ContainsKey("activeView"));
        Validate(r);
    }

    private static void Validate(JsonNode result)
    {
        var path = Path.Combine(Handshake.Fixtures.ContractsDir, "schemas", "open-document-list.json");
        var schema = JsonSchema.FromText(File.ReadAllText(path));
        var v = schema.Evaluate(result, new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List });
        Assert.True(v.IsValid, System.Text.Json.JsonSerializer.Serialize(v));
    }

    private sealed class FixedHash(string hash) : IBuildHashProvider
    {
        public string BuildHash { get; } = hash;
    }

    private sealed class AnyPeer : IPeerProcessCheck
    {
        public bool Matches(int claimedPid, ConnectionContext ctx) => true;
    }

    private static async Task<string[]> AckedCapabilities(params string[] requested)
    {
        var hello = Handshake.Fixtures.HelloExample();
        hello["requestedCapabilities"] = new JsonArray(requested.Select(c => (JsonNode?)JsonValue.Create(c)).ToArray());
        var outcome = await new HelloHandler(new FixedHash(Handshake.Fixtures.ExpectedHash), new AnyPeer())
            .HandleAsync(hello, new ConnectionContext("x"), CancellationToken.None);
        Assert.True(outcome.Accepted);
        return outcome.Ack!["capabilities"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
    }

    [Fact]
    public async Task Hello_acks_capability_only_when_requested()
    {
        Assert.Equal(new[] { OpenDocumentsMethods.Name }, await AckedCapabilities(OpenDocumentsMethods.Name));
        Assert.DoesNotContain(OpenDocumentsMethods.Name, await AckedCapabilities("agent.ping"));
    }
}
