using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Work;

namespace NanoBIM.Agent.Methods;

/// <summary>adapter.takeWork (contract addin-channel-work): the add-in pulls its session's queued work.</summary>
public static class AdapterTakeWorkMethod
{
    public const string Name = "adapter.takeWork";

    public static void Register(MethodRegistry registry, AdapterSessionRegistry sessions, AdapterWorkQueue queue) =>
        registry.Register(Name, (payload, ctx, ct) =>
        {
            if (payload is not JsonObject o || o.Count != 0) throw new InvalidPayloadException();
            // The session comes from the connection, never from the payload.
            if (!sessions.TryGetSessionId(ctx.ConnectionId, out var sid)) throw new InvalidPayloadException();
            var item = queue.TryTake(ctx.ConnectionId);
            return new ValueTask<JsonNode?>(new JsonObject { ["work"] = item?.ToJson() });
        });
}
