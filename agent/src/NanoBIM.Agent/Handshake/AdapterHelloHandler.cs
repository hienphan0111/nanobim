using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Handshake;

/// <summary>Validates the hello a Revit add-in sends (addin-channel-hello.json) and registers its session.</summary>
public sealed partial class AdapterHelloHandler : IHelloHandler
{
    private static readonly string[] Keys =
    {
        "channelVersion", "adapterBuildHash", "adapterContractVersion", "revitMajor", "revitBuild", "processId", "sessionId", "nonce",
    };

    [GeneratedRegex(@"^[a-f0-9]{64}\z")]
    private static partial Regex Hex64();

    private readonly IBuildHashProvider _buildHash;
    private readonly IPeerProcessCheck _peer;
    private readonly AdapterSessionRegistry _registry;
    private readonly TimeProvider _time;
    private readonly AdapterNotifier? _notifier;

    public AdapterHelloHandler(IBuildHashProvider buildHash, IPeerProcessCheck peer, AdapterSessionRegistry registry, TimeProvider? time = null, AdapterNotifier? notifier = null)
    {
        _buildHash = buildHash ?? throw new ArgumentNullException(nameof(buildHash));
        _peer = peer ?? throw new ArgumentNullException(nameof(peer));
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _time = time ?? TimeProvider.System;
        _notifier = notifier;
    }

    public ValueTask<HelloOutcome> HandleAsync(JsonNode payload, ConnectionContext ctx, CancellationToken ct)
    {
        JsonElement el;
        try
        {
            el = JsonSerializer.SerializeToElement(payload);
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return Reject("HELLO_INVALID");
        }

        if (!TryParse(el, out var hello, out var nonce)) return Reject("HELLO_INVALID");
        if (!_peer.Matches(hello.ProcessId, ctx)) return Reject("PEER_MISMATCH");
        var now = _time.GetUtcNow();
        var session = hello with { ConnectedAt = now };
        if (!_registry.TryAdd(ctx.ConnectionId, session)) return Reject("HELLO_INVALID");
        _notifier?.Register(ctx, session.SessionId);

        var ack = new JsonObject
        {
            ["bridgeVersion"] = 1,
            ["nonce"] = nonce,
            ["agentBuildHash"] = _buildHash.BuildHash,
            ["capabilities"] = new JsonArray(),
            ["acceptedAt"] = now.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        };
        return new(HelloOutcome.Accept(ack));
    }

    private static bool TryParse(JsonElement el, out AdapterSession session, out string nonce)
    {
        session = null!;
        nonce = "";
        if (el.ValueKind != JsonValueKind.Object) return false;
        var count = 0;
        foreach (var p in el.EnumerateObject())
        {
            if (Array.IndexOf(Keys, p.Name) < 0) return false;
            count++;
        }
        if (count != Keys.Length) return false; // duplicate names cannot occur in a JsonNode; missing keys do

        if (!Int(el, "channelVersion", out var cv) || cv != 1) return false;
        if (!Str(el, "adapterBuildHash", out var hash) || !Hex64().IsMatch(hash)) return false;
        if (!Str(el, "nonce", out var n) || !Hex64().IsMatch(n)) return false;
        if (!Str(el, "adapterContractVersion", out var acv) || acv != "2.1") return false;
        if (!Int(el, "revitMajor", out var major) || major < 2020) return false;
        if (!Str(el, "revitBuild", out var build) || build.Length == 0) return false;
        if (!Int(el, "processId", out var pid) || pid < 1) return false;
        if (!Str(el, "sessionId", out var sid)) return false;
        if (!Guid.TryParseExact(sid, "D", out var guid) || guid.ToString("D") != sid) return false;

        nonce = n;
        session = new AdapterSession(guid, pid, major, build, hash, acv, default);
        return true;
    }

    private static bool Str(JsonElement el, string name, out string value)
    {
        value = "";
        if (!el.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.String) return false;
        value = v.GetString()!;
        return true;
    }

    private static bool Int(JsonElement el, string name, out int value)
    {
        value = 0;
        if (!el.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Number) return false;
        var raw = v.GetRawText();
        if (raw.AsSpan().IndexOfAny('.', 'e', 'E') >= 0) return false;
        return v.TryGetInt32(out value);
    }

    private static ValueTask<HelloOutcome> Reject(string code) => new(HelloOutcome.Reject(code));
}
