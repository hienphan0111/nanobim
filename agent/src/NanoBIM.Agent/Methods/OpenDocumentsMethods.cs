using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Methods;

/// <summary>local.listOpenDocuments: read-only list of documents open in every connected Revit session.</summary>
public static class OpenDocumentsMethods
{
    public const string Name = "local.listOpenDocuments";
    public const int MaxItems = 512;

    public static void Register(MethodRegistry registry, DeviceCredentialStore credentials, AdapterSessionRegistry sessions) =>
        registry.Register(Name, (payload, _) =>
        {
            if (payload is not JsonObject obj || obj.Count != 0) throw new InvalidPayloadException();
            if (!credentials.TryGet(out var credential)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");
            var items = new JsonArray();
            // Snapshot is in connection order; sort documents within each session.
            var ordered = sessions.Snapshot()
                .SelectMany(s => s.Documents
                    .OrderBy(d => d.DisplayName, StringComparer.Ordinal)
                    .ThenBy(d => d.DocumentKey, StringComparer.Ordinal)
                    .Select(d => (s.Session, Doc: d)))
                .Take(MaxItems);
            foreach (var (session, d) in ordered)
            {
                var item = new JsonObject
                {
                    ["sessionId"] = session.SessionId.ToString("D"),
                    ["revitMajor"] = session.RevitMajor,
                    ["documentKey"] = d.DocumentKey,
                    ["identityKind"] = d.IdentityKind,
                    ["displayName"] = d.DisplayName,
                    ["epoch"] = d.Epoch,
                    ["active"] = d.Active,
                };
                if (d.ActiveView is { } v)
                    item["activeView"] = new JsonObject { ["uniqueId"] = v.UniqueId, ["name"] = v.Name, ["viewType"] = v.ViewType };
                items.Add(item);
            }
            return new ValueTask<JsonNode?>(new JsonObject { ["deviceId"] = credential.DeviceId.ToString("D"), ["items"] = items });
        });
}
