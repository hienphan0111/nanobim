using System.Text.Json;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Handshake;

/// <summary>The validated fields of an agent-channel-hello payload.</summary>
public sealed record HelloRequest(
    string ClientInstanceId,
    string ClientBuildHash,
    string ExpectedAgentBuildHash,
    int ClientProcessId,
    string Nonce,
    IReadOnlyList<string> RequestedCapabilities);

/// <summary>Hand-written equivalent of schemas/agent-channel-hello.json.</summary>
public static partial class HelloValidator
{
    private static readonly string[] Properties =
    {
        "channelVersion", "clientInstanceId", "clientBuildHash", "expectedAgentBuildHash",
        "clientProcessId", "nonce", "requestedCapabilities",
    };

    private const int MaxCapabilities = 64;
    private const int MaxCapabilityLength = 200;

    [GeneratedRegex("^[a-f0-9]{64}$", RegexOptions.CultureInvariant)]
    private static partial Regex HashPattern();

    public static bool TryValidate(JsonElement payload, out HelloRequest? request)
    {
        request = null;
        if (payload.ValueKind != JsonValueKind.Object) return false;

        var properties = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in payload.EnumerateObject())
        {
            if (Array.IndexOf(Properties, p.Name) < 0 || !properties.Add(p.Name)) return false;
        }
        if (properties.Count != Properties.Length) return false;

        if (!IsWhole(payload.GetProperty("channelVersion"), out var version) || version != 1) return false;
        if (!TryString(payload, "clientInstanceId", out var instanceId)
            || !Guid.TryParseExact(instanceId, "D", out _)) return false;
        if (!TryHash(payload, "clientBuildHash", out var clientHash)) return false;
        if (!TryHash(payload, "expectedAgentBuildHash", out var expectedHash)) return false;
        if (!IsWhole(payload.GetProperty("clientProcessId"), out var pid) || pid < 1 || pid > int.MaxValue) return false;
        if (!TryHash(payload, "nonce", out var nonce)) return false;

        var caps = payload.GetProperty("requestedCapabilities");
        if (caps.ValueKind != JsonValueKind.Array || caps.GetArrayLength() > MaxCapabilities) return false;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var list = new List<string>();
        foreach (var c in caps.EnumerateArray())
        {
            if (c.ValueKind != JsonValueKind.String) return false;
            var s = c.GetString()!;
            var length = s.EnumerateRunes().Count();
            if (length < 1 || length > MaxCapabilityLength) return false;
            if (!seen.Add(s)) return false;
            list.Add(s);
        }

        request = new HelloRequest(instanceId!, clientHash!, expectedHash!, (int)pid, nonce!, list);
        return true;
    }

    private static bool IsWhole(JsonElement e, out long value)
    {
        value = 0;
        if (e.ValueKind != JsonValueKind.Number) return false;
        if (e.TryGetInt64(out value)) return true;
        // Preserve exact decimal/exponent values; floating point can round a fraction into an integer.
        if (ChannelConnection.ParseIntegral(e.GetRawText()) is not { } exact) return false;
        value = exact;
        return true;
    }

    private static bool TryString(JsonElement obj, string name, out string? value)
    {
        var e = obj.GetProperty(name);
        value = e.ValueKind == JsonValueKind.String ? e.GetString() : null;
        return value is not null;
    }

    private static bool TryHash(JsonElement obj, string name, out string? value) =>
        TryString(obj, name, out value) && HashPattern().IsMatch(value!);
}
