using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Methods;

public static class ProjectBindingsMethods
{
    public const string Name = "agent.setProjectBindings";
    private const int MaxBindings = 1000;
    private const int MaxDocumentKeyLength = 512;
    private static readonly string[] IdentityKinds = { "STANDALONE", "CENTRAL", "CLOUD", "SESSION_ONLY" };

    public static void Register(MethodRegistry registry, ProjectBindingStore store)
    {
        registry.Register(Name, (payload, _) =>
        {
            var (projectId, bindings) = Parse(payload);
            store.Replace(projectId, bindings);
            return new ValueTask<JsonNode?>(new JsonObject());
        });
    }

    private static (Guid, List<ProjectBinding>) Parse(JsonNode? payload)
    {
        if (payload is not JsonObject obj || obj.Count != 2) throw new InvalidPayloadException();
        var projectId = ParseUuid(ReadString(obj, "projectId"));
        if (!obj.TryGetPropertyValue("bindings", out var node) || node is not JsonArray arr || arr.Count > MaxBindings) throw new InvalidPayloadException();
        var result = new List<ProjectBinding>(arr.Count);
        var ids = new HashSet<Guid>();
        var keys = new HashSet<(string, string)>();
        foreach (var item in arr)
        {
            if (item is not JsonObject o || o.Count != 3) throw new InvalidPayloadException();
            var id = ParseUuid(ReadString(o, "bindingId"));
            var kind = ReadString(o, "identityKind");
            var key = ReadString(o, "documentKey");
            if (Array.IndexOf(IdentityKinds, kind) < 0) throw new InvalidPayloadException();
            if (key.Length is < 1 or > MaxDocumentKeyLength) throw new InvalidPayloadException();
            if (!ids.Add(id) || !keys.Add((kind, key))) throw new InvalidPayloadException();
            result.Add(new ProjectBinding(id, kind, key));
        }
        return (projectId, result);
    }

    private static Guid ParseUuid(string s)
    {
        if (!Guid.TryParseExact(s, "D", out var g) || g.ToString("D") != s) throw new InvalidPayloadException();
        return g;
    }

    private static string ReadString(JsonObject obj, string name)
    {
        if (!obj.TryGetPropertyValue(name, out var node) || node is not JsonValue v || !v.TryGetValue<string>(out var s)) throw new InvalidPayloadException();
        return s;
    }
}
