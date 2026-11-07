extern alias agent;

using System.Text.Json.Nodes;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;
using static NanoBIM.RevitAddin.Core.Tests.Integration.ViewpointHarness;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>
/// captureViewpoint to local.focusViewpoint across the real agent pipes (F-RVT-FOCUS): the same rig as
/// CaptureEndToEndTests (ViewpointHarness) with a fake IViewFocuser and a fake focus document source. No sleeps decide an
/// outcome: the fake focuser runs on the fake Revit thread and bumps the epoch itself. Every frame of the add-in channel
/// is validated against its schema after each scenario.
/// </summary>
public class FocusEndToEndTests
{
    private static readonly CaptureCamera Camera = new(new CaptureVector(1, 2, 3), new CaptureVector(0, 1, 0), new CaptureVector(0, 0, 1));

    private static async Task<string> CaptureAsync(Rig rig, JsonObject context, CancellationToken ct)
    {
        rig.Capturer.Camera = Camera;
        var viewpoint = Ok(await rig.CaptureAsync(context, View3D, ct));
        AssertSchema("viewpoint.json", viewpoint);
        Assert.NotNull(viewpoint["target"]!["camera"]);
        return viewpoint["id"]!.GetValue<string>();
    }

    private static JsonObject AssertFocusResult(JsonObject reply)
    {
        var result = Ok(reply);
        AssertSchema("focus-result.json", result);
        return result;
    }

    private static string[] Warnings(JsonObject result) => result["warnings"]!.AsArray().Select(w => w!.GetValue<string>()).ToArray();

    private static string[] Selected(JsonObject result) => result["selectedUniqueIds"]!.AsArray().Select(w => w!.GetValue<string>()).ToArray();

    private static string ErrorCode(JsonObject reply)
    {
        AssertSchema("agent-channel-reply.json", reply);
        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Null(reply["result"]);
        return reply["error"]!["code"]!.GetValue<string>();
    }

    /// <summary>
    /// Every frame on the add-in channel validates, and exactly the expected number of focus results was sent. Returns
    /// the payloads of the focus results, in order.
    /// </summary>
    private static List<JsonObject> AssertChannel(Rig rig, int expectedFocusResults)
    {
        var (requests, received) = rig.Tap.Frames();
        var methods = new Dictionary<long, string>();
        var focusResults = new List<JsonObject>();
        foreach (var request in requests)
        {
            AssertSchema("agent-channel-request.json", request);
            var method = request["method"]!.GetValue<string>();
            methods[request["requestId"]!.GetValue<long>()] = method;
            switch (method)
            {
                case "channel.hello": AssertSchema("addin-channel-hello.json", request["payload"]!); break;
                case "adapter.documents": AssertSchema("addin-channel-documents.json", request["payload"]!); break;
                case "adapter.captureResult": AssertSchema("addin-channel-capture-result.json", request["payload"]!); break;
                case "adapter.focusResult":
                    AssertSchema("addin-channel-focus-result.json", request["payload"]!);
                    focusResults.Add(request["payload"]!.AsObject());
                    break;
            }
        }
        Assert.Equal(expectedFocusResults, focusResults.Count);
        foreach (var frame in received)
        {
            if (frame["kind"]?.GetValue<string>() == "notification")
            {
                AssertSchema("agent-channel-hello-ack.json#/$defs/notificationFrame", frame);
                Assert.Equal("adapter.workAvailable", frame["type"]!.GetValue<string>());
                continue;
            }
            AssertSchema("agent-channel-reply.json", frame);
            if (!frame["ok"]!.GetValue<bool>() || !methods.TryGetValue(frame["requestId"]!.GetValue<long>(), out var method)) continue;
            switch (method)
            {
                case "channel.hello": AssertSchema("agent-channel-hello-ack.json", frame["result"]!); break;
                case "adapter.takeWork": AssertSchema("addin-channel-work.json", frame["result"]!); break;
            }
        }
        return focusResults;
    }

    [Fact]
    public async Task A_captured_viewpoint_is_focused_with_the_captured_view_the_two_elements_and_CAMERA_NOT_RESTORED()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);

        var result = AssertFocusResult(await rig.FocusAsync(viewpointId, context, d.Token));

        Assert.Equal("APPLIED", result["state"]!.GetValue<string>());
        Assert.Equal(View3D, result["actualViewUniqueId"]!.GetValue<string>());
        Assert.Equal(ElementIds, Selected(result));
        Assert.Equal(new[] { "CAMERA_NOT_RESTORED" }, Warnings(result));
        Assert.True(JsonNode.DeepEquals(context, result["actualContext"]), result["actualContext"]!.ToJsonString());
        Assert.Equal(1, rig.Focuser.Calls);
        AssertChannel(rig, 1);
    }

    [Fact]
    public async Task A_model_change_since_the_capture_adds_MODEL_CHANGED_SINCE_CAPTURE()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);
        var oldEpoch = context["epoch"]!.GetValue<long>();

        rig.Tracker.MarkChanged(1);
        var changed = await rig.UntilAsync(r => r["contexts"]!.AsArray().Single()!["epoch"]!.GetValue<long>() != oldEpoch, d.Token);
        var fresh = changed["contexts"]!.AsArray().Single()!.AsObject();
        Assert.NotEqual(oldEpoch, fresh["epoch"]!.GetValue<long>());

        var result = AssertFocusResult(await rig.FocusAsync(viewpointId, fresh, d.Token));

        Assert.Equal("APPLIED", result["state"]!.GetValue<string>());
        Assert.Contains("MODEL_CHANGED_SINCE_CAPTURE", Warnings(result));
        Assert.Contains("CAMERA_NOT_RESTORED", Warnings(result));
        Assert.Equal(fresh["epoch"]!.GetValue<long>(), result["actualContext"]!["epoch"]!.GetValue<long>());
        AssertChannel(rig, 1);
    }

    [Fact]
    public async Task A_deleted_view_is_FOCUS_FAILED()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);
        rig.Focuser.Outcome = FocusOutcome.Failure("TARGET_NOT_FOUND");

        var reply = await rig.FocusAsync(viewpointId, context, d.Token);

        Assert.Equal("FOCUS_FAILED", ErrorCode(reply));
        Assert.Equal(1, rig.Focuser.Calls);
        var sent = Assert.Single(AssertChannel(rig, 1));
        Assert.Equal("FAILED", sent["status"]!.GetValue<string>());
        Assert.Equal("TARGET_NOT_FOUND", sent["failureCode"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_missing_element_is_APPLIED_with_ELEMENTS_NOT_FOUND()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);
        rig.Focuser.Outcome = FocusOutcome.Success(View3D, new[] { ElementIds[0] }, 1);

        var result = AssertFocusResult(await rig.FocusAsync(viewpointId, context, d.Token));

        Assert.Equal("APPLIED", result["state"]!.GetValue<string>());
        Assert.Equal(new[] { ElementIds[0] }, Selected(result));
        Assert.Contains("ELEMENTS_NOT_FOUND", Warnings(result));
        AssertChannel(rig, 1);
    }

    [Fact]
    public async Task An_epoch_change_during_the_focus_is_SNAPSHOT_STALE()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);
        rig.Focuser.BumpEpoch = true;

        var reply = await rig.FocusAsync(viewpointId, context, d.Token);

        Assert.Equal("SNAPSHOT_STALE", ErrorCode(reply));
        Assert.Equal(1, rig.Focuser.Calls);
        var sent = Assert.Single(AssertChannel(rig, 1));
        Assert.Equal("FAILED", sent["status"]!.GetValue<string>());
        Assert.Equal("STALE", sent["failureCode"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_replay_with_the_same_idempotency_key_returns_the_same_result_and_focuses_once()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        var viewpointId = await CaptureAsync(rig, context, d.Token);
        var key = Guid.NewGuid().ToString("D");

        var first = AssertFocusResult(await rig.FocusAsync(viewpointId, context, d.Token, key));
        var second = AssertFocusResult(await rig.FocusAsync(viewpointId, context, d.Token, key));

        Assert.True(JsonNode.DeepEquals(first, second), second.ToJsonString());
        Assert.Equal(1, rig.Focuser.Calls);
        AssertChannel(rig, 1);
    }
}
