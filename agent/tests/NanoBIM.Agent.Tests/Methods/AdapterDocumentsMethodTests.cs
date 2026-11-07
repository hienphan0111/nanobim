using System.IO.Pipes;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Logging;
using NanoBIM.Agent.Methods;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Methods;

public class AdapterDocumentsMethodTests
{
    private const string Conn = "c1";
    private static readonly ConnectionContext Ctx = new(Conn);

    private static AdapterSession S(int n) =>
        new(new Guid(n, 0, 0, new byte[8]), 100 + n, 2025, "b", new string('a', 64), "2.1", DateTimeOffset.UnixEpoch);

    private static (MethodRegistry Methods, AdapterSessionRegistry Sessions) Setup(bool session = true)
    {
        var sessions = new AdapterSessionRegistry();
        if (session) sessions.TryAdd(Conn, S(1));
        var methods = new MethodRegistry();
        AdapterDocumentsMethod.Register(methods, sessions);
        return (methods, sessions);
    }

    private static JsonObject Doc(string key = "k1", string kind = "STANDALONE", string name = "N", JsonNode? epoch = null, bool active = false) =>
        new() { ["documentKey"] = key, ["identityKind"] = kind, ["displayName"] = name, ["epoch"] = epoch ?? 0, ["active"] = active };

    private static JsonObject Payload(params JsonNode[] docs) => new() { ["documents"] = new JsonArray(docs) };

    private static async Task<JsonNode?> Call(MethodRegistry m, JsonNode? payload)
    {
        Assert.True(m.TryGet(AdapterDocumentsMethod.Name, out var r));
        return await r.Handler(payload, Ctx, CancellationToken.None);
    }

    private static Task Invalid(MethodRegistry m, JsonNode? payload) =>
        Assert.ThrowsAsync<InvalidPayloadException>(async () => await Call(m, payload));

    private static IReadOnlyList<OpenDocument> Stored(AdapterSessionRegistry s) => Assert.Single(s.Snapshot()).Documents;

    private static JsonObject View(string id = "v1") => new() { ["uniqueId"] = id, ["name"] = "Level 1", ["viewType"] = "FloorPlan" };

    [Fact]
    public async Task ActiveView_is_stored_then_removed_by_a_later_payload_without_it()
    {
        var (m, s) = Setup();
        var d = Doc("a", active: true);
        d["activeView"] = View();
        await Call(m, Payload(d, Doc("b")));
        Assert.Equal(new ActiveView("v1", "Level 1", "FloorPlan"), Stored(s)[0].ActiveView);
        Assert.Null(Stored(s)[1].ActiveView);
        await Call(m, Payload(Doc("a", active: true)));
        Assert.Null(Stored(s)[0].ActiveView);
    }

    [Fact]
    public async Task Malformed_ActiveView_is_rejected_and_previous_store_stays()
    {
        var (m, s) = Setup();
        await Call(m, Payload(Doc("keep")));
        var bad = new Action<JsonObject>[]
        {
            v => v["uniqueId"] = "",
            v => v["extra"] = 1,
            v => v["name"] = 5,
            v => v.Remove("viewType"),
        };
        foreach (var mutate in bad)
        {
            var v = View();
            mutate(v);
            var d = Doc("a", active: true);
            d["activeView"] = v;
            await Invalid(m, Payload(d));
        }
        var nonObj = Doc("a", active: true);
        nonObj["activeView"] = "x";
        await Invalid(m, Payload(nonObj));
        Assert.Equal("keep", Assert.Single(Stored(s)).DocumentKey);
    }

    [Fact]
    public void Lookup_returns_view_only_for_the_active_document()
    {
        var s = new AdapterSessionRegistry();
        s.TryAdd(Conn, S(1));
        var view = new ActiveView("v1", "n", "t");
        s.TryReplaceDocuments(Conn, new[]
        {
            new OpenDocument("a", "STANDALONE", "A", 0, true, view),
            new OpenDocument("b", "STANDALONE", "B", 0, false, view),
            new OpenDocument("c", "STANDALONE", "C", 0, false),
        });
        Assert.Equal((true, "v1"), s.GetActiveView(Conn, "a"));
        Assert.Equal((false, (string?)null), s.GetActiveView(Conn, "b"));
        Assert.Equal((false, (string?)null), s.GetActiveView(Conn, "zz"));
        Assert.Equal((false, (string?)null), s.GetActiveView("other", "a"));
        s.TryReplaceDocuments(Conn, new[] { new OpenDocument("a", "STANDALONE", "A", 0, true) });
        Assert.Equal((true, (string?)null), s.GetActiveView(Conn, "a"));
    }

    [Fact]
    public async Task Valid_list_is_stored_and_second_list_replaces_wholesale()
    {
        var (m, s) = Setup();
        Assert.Empty(Assert.IsType<JsonObject>(await Call(m, Payload(Doc("a", "CENTRAL", "A", 5L, true), Doc("b")))));
        Assert.Equal(new[] { new OpenDocument("a", "CENTRAL", "A", 5, true), new OpenDocument("b", "STANDALONE", "N", 0, false) }, Stored(s));
        await Call(m, Payload(Doc("z", epoch: 0)));
        Assert.Equal(new[] { new OpenDocument("z", "STANDALONE", "N", 0, false) }, Stored(s));
        await Call(m, Payload());
        Assert.Empty(Stored(s));
    }

    [Fact]
    public async Task Invalid_payloads_are_rejected_and_previous_list_is_kept()
    {
        var (m, s) = Setup();
        await Call(m, Payload(Doc("keep")));
        var tooMany = Payload(Enumerable.Range(0, 65).Select(i => (JsonNode)Doc("k" + i)).ToArray());
        var extraRoot = Payload(Doc()); extraRoot["x"] = 1;
        var extraItem = Doc(); extraItem["x"] = 1;
        var missing = Doc(); missing.Remove("active");
        var bad = new JsonNode?[]
        {
            null, new JsonArray(), Payload(Doc("d", active: true), Doc("e", active: true)), Payload(Doc("d"), Doc("d")),
            tooMany, extraRoot, Payload(extraItem), Payload(missing),
            Payload(Doc(epoch: 1.5)), Payload(Doc(epoch: -1)), Payload(Doc(epoch: JsonNode.Parse("1.0"))),
            Payload(Doc(epoch: JsonNode.Parse("9223372036854775808"))), Payload(Doc(epoch: "1")),
            Payload(Doc(kind: "cloud")), Payload(Doc(kind: "CLOUD ")), Payload(Doc(name: "")), Payload(Doc(name: new string('n', 256))),
            Payload(Doc(key: "")), Payload(Doc(key: new string('k', 513))),
            new JsonObject { ["documents"] = "x" },
            new JsonObject { ["documents"] = new JsonArray(5) },
        };
        foreach (var b in bad) await Invalid(m, b);
        Assert.Equal("keep", Assert.Single(Stored(s)).DocumentKey);
        await Call(m, Payload(Enumerable.Range(0, 64).Select(i => (JsonNode)Doc("k" + i, epoch: long.MaxValue)).ToArray()));
        Assert.Equal(64, Stored(s).Count);
    }

    [Fact]
    public async Task Connection_without_session_stores_nothing()
    {
        var (m, s) = Setup(session: false);
        await Invalid(m, Payload(Doc()));
        Assert.Empty(s.Snapshot());
    }

    [Theory]
    [InlineData("{\"documents\":[],\"documents\":[]}")]
    [InlineData("{\"documents\":[{\"documentKey\":\"a\",\"documentKey\":\"b\",\"identityKind\":\"CLOUD\",\"displayName\":\"N\",\"epoch\":0,\"active\":false}]}")]
    public void Duplicate_property_names_in_the_payload_are_rejected_by_the_frame_decoder(string payload)
    {
        // Duplicates never reach the handler: the frame decoder rejects them (no last-wins) and the connection closes.
        var raw = System.Text.Encoding.UTF8.GetBytes("{\"method\":\"adapter.documents\",\"payload\":" + payload + ",\"requestId\":1}");
        var frame = new byte[4 + raw.Length];
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(frame, raw.Length);
        raw.CopyTo(frame, 4);
        var ex = Assert.Throws<FrameException>(() => FrameCodec.ReadAsync(new MemoryStream(frame), CancellationToken.None).AsTask().GetAwaiter().GetResult());
        Assert.Equal(FrameErrorCode.InvalidJson, ex.Code);
    }

    [Fact]
    public void Stored_list_cannot_be_mutated_through_the_snapshot()
    {
        var (_, s) = Setup();
        s.TryReplaceDocuments(Conn, new[] { new OpenDocument("x", "CLOUD", "X", 1, true) });
        Assert.IsNotType<OpenDocument[]>(Stored(s));
    }

    [Fact]
    public async Task Concurrent_replace_and_snapshot_never_see_a_partial_list()
    {
        var (m, s) = Setup();
        var lists = new[] { 1, 17, 64 }.Select(n => Enumerable.Range(0, n).Select(i => new OpenDocument("k" + n + "_" + i, "STANDALONE", "N", n, false)).ToArray()).ToArray();
        using var stop = new CancellationTokenSource();
        var writer = Task.Run(() => { var i = 0; while (!stop.IsCancellationRequested) s.TryReplaceDocuments(Conn, lists[i++ % 3]); });
        var bad = 0;
        var reader = Task.Run(() =>
        {
            for (var i = 0; i < 20000; i++)
            {
                var d = s.Snapshot()[0].Documents;
                if (d.Count > 0 && (d.Any(x => x.Epoch != d[0].Epoch) || d.Count != d[0].Epoch)) bad++;
            }
        });
        await reader;
        stop.Cancel();
        await writer;
        Assert.Equal(0, bad);
    }

    [Fact]
    public void Snapshot_is_ordered_by_connection_sequence_and_remove_drops_list()
    {
        var s = new AdapterSessionRegistry();
        s.TryAdd("a", S(1)); s.TryAdd("b", S(2));
        s.TryReplaceDocuments("b", new[] { new OpenDocument("x", "CLOUD", "X", 1, true) });
        var snap = s.Snapshot();
        Assert.Equal(new[] { S(1), S(2) }, snap.Select(e => e.Session));
        Assert.Empty(snap[0].Documents);
        s.Remove("b");
        Assert.False(s.TryReplaceDocuments("b", Array.Empty<OpenDocument>()));
        Assert.Single(s.Snapshot());
    }

    private sealed class FixedHash(string hash) : IBuildHashProvider { public string BuildHash { get; } = hash; }
    private sealed class OkPeer : IPeerProcessCheck { public bool Matches(int claimedPid, ConnectionContext ctx) => true; }

    [Fact]
    public void Only_the_addin_registry_serves_adapter_documents()
    {
        var sessions = new AdapterSessionRegistry();
        var desktop = Program.BuildDesktopRegistry(new FixedHash(Fixtures.ExpectedHash), new Credentials.DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), sessions, TimeProvider.System);
        Assert.False(desktop.TryGet(AdapterDocumentsMethod.Name, out _));
        Assert.True(Program.BuildAddinRegistry(sessions).TryGet(AdapterDocumentsMethod.Name, out _));
    }

    [Fact]
    public async Task On_the_desktop_pipe_adapter_documents_is_an_unknown_method()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var sessions = new AdapterSessionRegistry();
        sessions.TryAdd(Conn, S(1));
        var log = new JsonLineChannelLog(TextWriter.Synchronized(new StringWriter()));
        var methods = Program.BuildDesktopRegistry(new FixedHash(Fixtures.ExpectedHash), new Credentials.DeviceCredentialStore(), new LocalHandshakeStore(), new ProjectBindingStore(), sessions, TimeProvider.System);
        var conn = new ChannelConnection(new HelloHandler(new FixedHash(Fixtures.ExpectedHash), new SkippedPeerProcessCheck()), methods, log);
        var name = PipeNames.PipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
        var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log);
        using var cts = new CancellationTokenSource();
        var run = server.RunAsync(name, cts.Token);
        using (var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous))
        {
            await client.ConnectAsync(deadline.Token);
            await client.WriteAsync(Fixtures.HelloRequestFrameBytes(), deadline.Token);
            await client.FlushAsync(deadline.Token);
            Assert.NotNull((await FrameCodec.ReadAsync(client, deadline.Token))!["result"]);
            await FrameCodec.WriteAsync(client, new JsonObject { ["method"] = "adapter.documents", ["payload"] = Payload(Doc()), ["requestId"] = 2 }, deadline.Token);
            Assert.Equal("METHOD_NOT_FOUND", (await FrameCodec.ReadAsync(client, deadline.Token))!["error"]!["code"]!.GetValue<string>());
        }
        Assert.Empty(Stored(sessions));
        cts.Cancel();
        try { await run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
    }

    [Fact]
    public async Task Over_the_addin_pipe_documents_are_stored_removed_on_close_and_never_logged()
    {
        const string KeySentinel = "KEY-SENTINEL-77", TitleSentinel = "TITLE-SENTINEL-88";
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var sessions = new AdapterSessionRegistry();
        var text = new StringWriter();
        var log = new JsonLineChannelLog(TextWriter.Synchronized(text));
        var methods = new MethodRegistry();
        PingMethod.Register(methods);
        AdapterDocumentsMethod.Register(methods, sessions);
        var conn = new ChannelConnection(new AdapterHelloHandler(new FixedHash(Fixtures.ExpectedHash), new OkPeer(), sessions), methods, log);
        var name = PipeNames.AddinPipeShortName($"S-1-5-21-{Random.Shared.NextInt64()}-{Random.Shared.NextInt64()}");
        var server = new PipeServer(new DefaultPipeFactory(), new NullPeerProcessIdProvider(), conn, log, maxConnections: 8,
            onConnectionClosed: c => sessions.Remove(c.ConnectionId));
        using var cts = new CancellationTokenSource();
        var run = server.RunAsync(name, cts.Token);

        var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(deadline.Token);
        var hello = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "examples", "addin-channel-hello.json")))!.AsObject();
        await FrameCodec.WriteAsync(client, new JsonObject { ["method"] = "channel.hello", ["payload"] = hello, ["requestId"] = 1 }, deadline.Token);
        Assert.NotNull(await FrameCodec.ReadAsync(client, deadline.Token));

        await FrameCodec.WriteAsync(client, new JsonObject { ["method"] = "adapter.documents", ["payload"] = Payload(Doc(KeySentinel, name: TitleSentinel)), ["requestId"] = 2 }, deadline.Token);
        Assert.Empty((await FrameCodec.ReadAsync(client, deadline.Token))!["result"]!.AsObject());
        Assert.Equal(KeySentinel, Stored(sessions)[0].DocumentKey);
        await FrameCodec.WriteAsync(client, new JsonObject { ["method"] = "adapter.documents", ["payload"] = Payload(Doc(KeySentinel, name: TitleSentinel, active: true), Doc("o", active: true)), ["requestId"] = 3 }, deadline.Token);
        Assert.Equal("INVALID_REQUEST", (await FrameCodec.ReadAsync(client, deadline.Token))!["error"]!["code"]!.GetValue<string>());
        Assert.False(Stored(sessions)[0].Active);

        client.Dispose();
        var until = DateTime.UtcNow.AddSeconds(5);
        while (sessions.Count != 0 && DateTime.UtcNow < until) await Task.Delay(20);
        Assert.Equal(0, sessions.Count);
        Assert.Empty(sessions.Snapshot());
        cts.Cancel();
        try { await run.WaitAsync(TimeSpan.FromSeconds(10)); } catch (OperationCanceledException) { }
        var logged = text.ToString();
        Assert.Contains("adapter.documents", logged);
        Assert.DoesNotContain(KeySentinel, logged);
        Assert.DoesNotContain(TitleSentinel, logged);
    }
}
