using System.Text.Json.Nodes;
using System.Security.Cryptography;
using Json.Schema;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Tests.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public sealed class ViewpointImageMethodsTests : IDisposable
{
    private static readonly Guid Project = Guid.Parse("11111111-1111-4111-8111-111111111111");
    private static readonly Guid Other = Guid.Parse("99999999-9999-4999-8999-999999999999");
    private readonly string _root = Path.Combine(Path.GetTempPath(), "nb-vpimg-" + Guid.NewGuid().ToString("N"));
    public void Dispose() { try { Directory.Delete(_root, true); } catch (IOException) { } }

    private sealed class FakeClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 11, 6, 8, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class FixedHash : IBuildHashProvider { public string BuildHash { get; } = Fixtures.ExpectedHash; }

    private sealed class Log : IChannelLog
    {
        public readonly List<(Guid Id, string Stored, string Actual)> Integrity = new();
        public void ConnectionAccepted(string connectionId) { }
        public void HelloOk(string connectionId) { }
        public void HelloRejected(string connectionId, string code) { }
        public void RequestError(string connectionId, string? method, string code) { }
        public void RequestCancelFailed(string connectionId, string? method) { }
        public void ConnectionClosed(string connectionId, string reason) { }
        public void CaptureIntegrityFailed(Guid viewpointId, string s, string a) => Integrity.Add((viewpointId, s, a));
    }

    private sealed class Env
    {
        public readonly CaptureStore Captures;
        public readonly FakeClock Clock = new();
        public readonly MethodRegistry Registry = new();
        public readonly Log Log = new();

        public Env(string root, bool handshake = true, bool enroll = true)
        {
            Captures = new CaptureStore(root, Clock);
            var handshakes = new LocalHandshakeStore();
            var credentials = new DeviceCredentialStore();
            if (handshake) handshakes.Put(Project, new StoredHandshake(new string('c', 64), "2.1"));
            if (handshake) handshakes.Put(Other, new StoredHandshake(new string('c', 64), "2.1"));
            if (enroll) credentials.Set(new DeviceCredentialStore.Credential(Guid.NewGuid(), "T", "2026-12-01T00:00:00Z"));
            ViewpointImageMethods.Register(Registry, credentials, handshakes, Captures, Log);
        }

        public (Guid Id, string Path, byte[] Bytes, string Sha) Store(int size, Guid? project = null)
        {
            var bytes = new byte[size];
            new Random(7).NextBytes(bytes);
            var work = Guid.NewGuid();
            var dir = Captures.CreateWorkDirectory(work);
            var path = Path.Combine(dir, "capture.png");
            File.WriteAllBytes(path, bytes);
            var sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            var id = Guid.NewGuid();
            Captures.Add(new StoredViewpoint(id, project ?? Project, work, new JsonObject(), path, sha, size));
            return (id, path, bytes, sha);
        }

        public Task<JsonNode?> Call(JsonNode payload)
        {
            Assert.True(Registry.TryGet(ViewpointImageMethods.Name, out var r));
            return r.Handler(payload, new ConnectionContext("desktop"), default).AsTask();
        }

        public async Task<string> Code(JsonNode payload)
        {
            var e = await Assert.ThrowsAnyAsync<Exception>(() => Call(payload));
            return e switch { ChannelErrorException c => c.Code, InvalidPayloadException => "INVALID_REQUEST", _ => throw e };
        }
    }

    private static JsonObject Req(Guid id, long offset = 0, Guid? project = null) => new()
    {
        ["projectId"] = (project ?? Project).ToString("D"), ["viewpointId"] = id.ToString("D"), ["offset"] = offset,
    };

    [Fact]
    public async Task Reads_three_chunks_that_match_the_schema_and_the_file()
    {
        var e = new Env(_root);
        var (id, _, bytes, sha) = e.Store(1_200_000);
        var all = new List<byte>();
        long offset = 0;
        var chunks = 0;
        while (true)
        {
            var r = (await e.Call(Req(id, offset)))!.AsObject();
            AssertMatchesSchema(r);
            Assert.Equal(sha, r["sha256"]!.GetValue<string>());
            Assert.Equal(1_200_000, r["byteLength"]!.GetValue<long>());
            Assert.Equal(offset, r["offset"]!.GetValue<long>());
            all.AddRange(Convert.FromBase64String(r["dataBase64"]!.GetValue<string>()));
            chunks++;
            if (r["nextOffset"] is null) break;
            offset = r["nextOffset"]!.GetValue<long>();
        }
        Assert.Equal(3, chunks);
        Assert.Equal(bytes, all.ToArray());
        Assert.Empty(e.Log.Integrity);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(1_200_000)]
    [InlineData(600_000)]
    [InlineData(-524288)]
    public async Task Bad_offset_is_invalid_request(long offset)
    {
        var e = new Env(_root);
        var (id, _, _, _) = e.Store(1_200_000);
        Assert.Equal("INVALID_REQUEST", await e.Code(Req(id, offset)));
        Assert.NotNull(e.Captures.TryGet(id));
    }

    [Fact]
    public async Task Bad_shape_is_invalid_request()
    {
        var e = new Env(_root, handshake: false, enroll: false);
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject { ["projectId"] = "x", ["viewpointId"] = Guid.NewGuid().ToString("D"), ["offset"] = 0 }));
        Assert.Equal("INVALID_REQUEST", await e.Code(new JsonObject { ["projectId"] = Project.ToString("D"), ["viewpointId"] = Guid.NewGuid().ToString("D") }));
        var extra = Req(Guid.NewGuid()); extra["x"] = 1;
        Assert.Equal("INVALID_REQUEST", await e.Code(extra));
        var frac = Req(Guid.NewGuid()); frac["offset"] = 1.5;
        Assert.Equal("INVALID_REQUEST", await e.Code(frac));
        Assert.Equal("INVALID_REQUEST", await e.Code(Req(Guid.NewGuid(), 1)));
    }

    [Fact]
    public async Task Modified_file_is_not_found_removed_and_logged_once()
    {
        var e = new Env(_root);
        var (id, path, bytes, sha) = e.Store(1000);
        bytes[5] ^= 1;
        File.WriteAllBytes(path, bytes);
        Assert.Equal("NOT_FOUND", await e.Code(Req(id)));
        Assert.Null(e.Captures.TryGet(id));
        Assert.False(File.Exists(path));
        Assert.Equal("NOT_FOUND", await e.Code(Req(id)));
        var line = Assert.Single(e.Log.Integrity);
        Assert.Equal(id, line.Id);
        Assert.Equal(sha[..8], line.Stored);
        Assert.Equal(8, line.Actual.Length);
    }

    [Fact]
    public async Task Resized_file_is_not_found_and_removed()
    {
        var e = new Env(_root);
        var (id, path, bytes, _) = e.Store(1000);
        File.WriteAllBytes(path, bytes.Concat(new byte[] { 1 }).ToArray());
        Assert.Equal("NOT_FOUND", await e.Code(Req(id)));
        Assert.Null(e.Captures.TryGet(id));
        Assert.Single(e.Log.Integrity);
    }

    [Fact]
    public async Task Deleted_file_is_not_found_and_removed()
    {
        var e = new Env(_root);
        var (id, path, _, _) = e.Store(1000);
        File.Delete(path);
        Assert.Equal("NOT_FOUND", await e.Code(Req(id)));
        Assert.Null(e.Captures.TryGet(id));
        Assert.Single(e.Log.Integrity);
    }

    [Fact]
    public async Task Later_offsets_read_the_slice_without_rehashing()
    {
        var e = new Env(_root);
        var (id, path, bytes, _) = e.Store(1_200_000);
        bytes[0] ^= 1; // only the first chunk is covered by the re-hash
        File.WriteAllBytes(path, bytes);
        var r = (await e.Call(Req(id, 524288)))!.AsObject();
        Assert.Equal(524288, r["offset"]!.GetValue<long>());
        Assert.Equal(1048576, r["nextOffset"]!.GetValue<long>());
        Assert.Empty(e.Log.Integrity);
    }

    [Fact]
    public async Task Unknown_expired_and_foreign_project_are_not_found()
    {
        var e = new Env(_root);
        Assert.Equal("NOT_FOUND", await e.Code(Req(Guid.NewGuid())));
        var (id, _, _, _) = e.Store(100);
        Assert.Equal("NOT_FOUND", await e.Code(Req(id, 0, Other)));
        Assert.NotNull(e.Captures.TryGet(id));
        e.Clock.Now += CaptureStore.Ttl + TimeSpan.FromSeconds(1);
        Assert.Equal("NOT_FOUND", await e.Code(Req(id)));
    }

    [Fact]
    public async Task Checks_handshake_then_device_before_lookup()
    {
        var noHandshake = new Env(_root + "a", handshake: false, enroll: false);
        Assert.Equal("LOCAL_HANDSHAKE_REQUIRED", await noHandshake.Code(Req(Guid.NewGuid())));
        var noDevice = new Env(_root + "b", enroll: false);
        Assert.Equal("DEVICE_NOT_ENROLLED", await noDevice.Code(Req(Guid.NewGuid())));
    }

    [Fact]
    public void Capability_is_advertised_and_method_is_pipe_only_on_the_desktop_registry()
    {
        Assert.Contains(ViewpointImageMethods.Name, HelloHandler.SupportedCapabilities);
        Assert.DoesNotContain("local.getViewpointImage", HelloHandler.SupportedCapabilities);
        var desktop = Program.BuildDesktopRegistry(new FixedHash(), new DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(),
            new AdapterSessionRegistry(), TimeProvider.System, captures: new CaptureStore(_root, TimeProvider.System));
        Assert.True(desktop.TryGet(ViewpointImageMethods.Name, out _));
        Assert.False(Program.BuildAddinRegistry(new AdapterSessionRegistry()).TryGet(ViewpointImageMethods.Name, out _));
    }

    private static void AssertMatchesSchema(JsonObject result)
    {
        var schemasDir = Path.Combine(Fixtures.ContractsDir, "schemas");
        var options = new EvaluationOptions { RequireFormatValidation = true, OutputFormat = OutputFormat.List };
        var baseUri = new Uri("https://contracts.test/");
        foreach (var name in Directory.GetFiles(schemasDir, "*.json").Select(Path.GetFileName))
            options.SchemaRegistry.Register(new Uri(baseUri, name!), JsonSchema.FromText(File.ReadAllText(Path.Combine(schemasDir, name!))));
        var validation = ((JsonSchema)options.SchemaRegistry.Get(new Uri(baseUri, "agent-viewpoint-image-chunk.json"))).Evaluate(result, options);
        Assert.True(validation.IsValid, System.Text.Json.JsonSerializer.Serialize(validation));
    }
}
