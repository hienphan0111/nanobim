using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;

namespace NanoBIM.Agent.Methods;

public static class PingMethod
{
    public const string Name = "agent.ping";

    public static void Register(MethodRegistry registry) =>
        registry.Register(Name, (_, _) => new ValueTask<JsonNode?>(new JsonObject()));
}
