using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;

namespace NanoBIM.Agent.Methods;

public static class DeviceCredentialMethods
{
    public const string SetName = "agent.setDeviceCredential";
    public const string ClearName = "agent.clearDeviceCredential";
    private const int MaxTokenLength = 4096;
    private static readonly Regex DateTimeFormat = new(
        @"^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})\z", RegexOptions.CultureInvariant);

    public static void Register(MethodRegistry registry, DeviceCredentialStore store)
    {
        registry.Register(SetName, (payload, _) =>
        {
            store.Set(Parse(payload));
            return new ValueTask<JsonNode?>(new JsonObject());
        });
        registry.Register(ClearName, (payload, _) =>
        {
            if (payload is not JsonObject obj || obj.Count != 0) throw new InvalidPayloadException();
            store.Clear();
            return new ValueTask<JsonNode?>(new JsonObject());
        });
    }

    private static DeviceCredentialStore.Credential Parse(JsonNode? payload)
    {
        if (payload is not JsonObject obj || obj.Count != 3) throw new InvalidPayloadException();
        var deviceId = ReadString(obj, "deviceId");
        var token = ReadString(obj, "token");
        var expiresAt = ReadString(obj, "expiresAt");
        if (deviceId.Length != 36 || !Guid.TryParseExact(deviceId, "D", out var id)) throw new InvalidPayloadException();
        if (token.EnumerateRunes().Count() is < 1 or > MaxTokenLength) throw new InvalidPayloadException();
        if (!DateTimeFormat.IsMatch(expiresAt) || !DateTimeOffset.TryParse(expiresAt, CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
        {
            throw new InvalidPayloadException();
        }
        return new DeviceCredentialStore.Credential(id, token, expiresAt);
    }

    private static string ReadString(JsonObject obj, string name)
    {
        if (!obj.TryGetPropertyValue(name, out var node) || node is not JsonValue v || !v.TryGetValue<string>(out var s)) throw new InvalidPayloadException();
        return s;
    }
}
