extern alias agent;

using System.Text.Json.Nodes;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;
using static NanoBIM.RevitAddin.Core.Tests.Integration.ViewpointHarness;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>
/// agent.focusTarget across the real agent pipes for a server target captured in another Revit session (R2-REVIT-07).
/// Same rig as FocusEndToEndTests. Every add-in frame and every focus result is validated against its schema.
/// </summary>
public class FocusTargetEndToEndTests
{
    private static JsonObject Target(JsonObject current, Action<JsonObject>? tweak = null)
    {
        var ctx = current.DeepClone().AsObject();
        ctx["sessionId"] = Guid.NewGuid().ToString("D");
        ctx["epoch"] = current["epoch"]!.GetValue<long>() - 1;
        tweak?.Invoke(ctx);
        return new JsonObject
        {
            ["context"] = ctx,
            ["viewUniqueId"] = View3D,
            ["elementUniqueIds"] = new JsonArray(ElementIds.Select(e => (JsonNode?)JsonValue.Create(e)).ToArray()),
        };
    }

    private static async Task<JsonObject> CurrentAsync(Rig rig, CancellationToken ct)
    {
        var bound = await rig.BindAsync(ct);
        // The bound epoch may be 0; bump it so the target can carry a strictly older epoch.
        var oldEpoch = bound["epoch"]!.GetValue<long>();
        rig.Tracker.MarkChanged(1);
        var changed = await rig.UntilAsync(r => r["contexts"]!.AsArray().Single()!["epoch"]!.GetValue<long>() != oldEpoch, ct);
        var context = changed["contexts"]!.AsArray().Single()!.AsObject();
        Assert.True(context["epoch"]!.GetValue<long>() >= 1);
        return context;
    }

    private static string ErrorCode(JsonObject reply)
    {
        AssertSchema("agent-channel-reply.json", reply);
        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        return reply["error"]!["code"]!.GetValue<string>();
    }

    /// <summary>Validates every add-in frame; returns the focus work items handed to the add-in and the focus results it sent.</summary>
    private static (List<JsonObject> Work, List<JsonObject> Results) AssertChannel(Rig rig)
    {
        var (requests, received) = rig.Tap.Frames();
        var methods = new Dictionary<long, string>();
        var results = new List<JsonObject>();
        foreach (var request in requests)
        {
            AssertSchema("agent-channel-request.json", request);
            var method = request["method"]!.GetValue<string>();
            methods[request["requestId"]!.GetValue<long>()] = method;
            switch (method)
            {
                case "channel.hello": AssertSchema("addin-channel-hello.json", request["payload"]!); break;
                case "adapter.documents": AssertSchema("addin-channel-documents.json", request["payload"]!); break;
                case "adapter.focusResult":
                    AssertSchema("addin-channel-focus-result.json", request["payload"]!);
                    results.Add(request["payload"]!.AsObject());
                    break;
            }
        }
        var work = new List<JsonObject>();
        foreach (var frame in received)
        {
            if (frame["kind"]?.GetValue<string>() == "notification")
            {
                AssertSchema("agent-channel-hello-ack.json#/$defs/notificationFrame", frame);
                continue;
            }
            AssertSchema("agent-channel-reply.json", frame);
            if (!frame["ok"]!.GetValue<bool>() || !methods.TryGetValue(frame["requestId"]!.GetValue<long>(), out var method)) continue;
            switch (method)
            {
                case "channel.hello": AssertSchema("agent-channel-hello-ack.json", frame["result"]!); break;
                case "adapter.takeWork":
                    AssertSchema("addin-channel-work.json", frame["result"]!);
                    if (frame["result"]!["work"] is JsonObject w && w["kind"]!.GetValue<string>() == "viewpoint.focus") work.Add(w);
                    break;
            }
        }
        return (work, results);
    }

    [Fact]
    public async Task A_target_from_another_session_is_APPLIED_with_MODEL_CHANGED_SINCE_CAPTURE_at_the_current_epoch()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await CurrentAsync(rig, d.Token);

        var reply = await rig.FocusTargetAsync(Target(context), context, Guid.NewGuid().ToString("D"), d.Token);

        var result = Ok(reply);
        AssertSchema("focus-result.json", result);
        Assert.Equal("APPLIED", result["state"]!.GetValue<string>());
        Assert.Contains("MODEL_CHANGED_SINCE_CAPTURE", result["warnings"]!.AsArray().Select(w => w!.GetValue<string>()));
        Assert.Equal(ElementIds, result["selectedUniqueIds"]!.AsArray().Select(w => w!.GetValue<string>()).ToArray());
        Assert.Equal(1, rig.Focuser.Calls);
        var (work, results) = AssertChannel(rig);
        Assert.Single(results);
        var item = Assert.Single(work);
        Assert.Equal(context["epoch"]!.GetValue<long>(), item["epoch"]!.GetValue<long>());
    }

    [Fact]
    public async Task A_deleted_view_is_FOCUS_FAILED()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await CurrentAsync(rig, d.Token);
        rig.Focuser.Outcome = FocusOutcome.Failure("TARGET_NOT_FOUND");

        var reply = await rig.FocusTargetAsync(Target(context), context, Guid.NewGuid().ToString("D"), d.Token);

        Assert.Equal("FOCUS_FAILED", ErrorCode(reply));
        var (work, results) = AssertChannel(rig);
        Assert.Single(work);
        var sent = Assert.Single(results);
        Assert.Equal("FAILED", sent["status"]!.GetValue<string>());
        Assert.Equal("TARGET_NOT_FOUND", sent["failureCode"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_target_for_another_document_is_CONTEXT_MISMATCH_and_sends_no_work()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await CurrentAsync(rig, d.Token);

        var reply = await rig.FocusTargetAsync(Target(context, c => c["documentKey"] = "other-document-key"), context, Guid.NewGuid().ToString("D"), d.Token);

        Assert.Equal("CONTEXT_MISMATCH", ErrorCode(reply));
        Assert.Equal(0, rig.Focuser.Calls);
        var (work, results) = AssertChannel(rig);
        Assert.Empty(work);
        Assert.Empty(results);
    }

    [Fact]
    public async Task A_replay_with_the_same_idempotency_key_sends_exactly_one_work_item()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await CurrentAsync(rig, d.Token);
        var target = Target(context);
        var key = Guid.NewGuid().ToString("D");

        var first = Ok(await rig.FocusTargetAsync(target, context, key, d.Token));
        var second = Ok(await rig.FocusTargetAsync(target, context, key, d.Token));

        AssertSchema("focus-result.json", first);
        AssertSchema("focus-result.json", second);
        Assert.Equal("APPLIED", first["state"]!.GetValue<string>());
        Assert.True(JsonNode.DeepEquals(first, second), second.ToJsonString());
        Assert.Equal(1, rig.Focuser.Calls);
        var (work, results) = AssertChannel(rig);
        Assert.Single(work);
        Assert.Single(results);
    }
}
