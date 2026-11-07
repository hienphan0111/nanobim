extern alias agent;

using System.IO.Pipes;
using System.Text.Json.Nodes;
using Json.Schema;
using agent::NanoBIM.Agent.Channel;
using agent::NanoBIM.Agent.Credentials;
using agent::NanoBIM.Agent.Handshake;
using agent::NanoBIM.Agent.Logging;
using agent::NanoBIM.Agent.Methods;
using agent::NanoBIM.Agent.Pipes;
using agent::NanoBIM.Agent.Captures;
using agent::NanoBIM.Agent.Snapshots;
using agent::NanoBIM.Agent.Work;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;
using Xunit;
using AgentFrameCodec = agent::NanoBIM.Agent.Channel.FrameCodec;
using AgentPipeNames = agent::NanoBIM.Agent.Identity.PipeNames;

using static NanoBIM.RevitAddin.Core.Tests.Integration.ViewpointHarness;

namespace NanoBIM.RevitAddin.Core.Tests.Integration;

/// <summary>
/// captureViewpoint to SNAPSHOT_STALE across the real agent pipes (F-RVT-CAPTURE): Core AdapterLink + DocumentTracker +
/// WorkPoller + RevitWorkQueue + CaptureJob over a fake IViewCapturer, driven only through desktop-pipe requests.
/// Same real named-pipe streams as SnapshotEndToEndTests, so these are plain facts too. No sleeps decide an outcome:
/// the fake capturer runs on the fake Revit thread and bumps the epoch itself.
/// </summary>
public class CaptureEndToEndTests
{
    [Fact]
    public async Task A_capture_returns_a_valid_viewpoint_whose_image_hash_matches_the_bytes_written()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);

        var viewpoint = Ok(await rig.CaptureAsync(context, View3D, d.Token));

        AssertSchema("viewpoint.json", viewpoint);
        Assert.Equal(1, rig.Capturer.Calls);
        var target = viewpoint["target"]!.AsObject();
        Assert.True(JsonNode.DeepEquals(context, target["context"]), target["context"]!.ToJsonString());
        Assert.Equal(View3D, target["viewUniqueId"]!.GetValue<string>());
        Assert.Equal(ElementIds, target["elementUniqueIds"]!.AsArray().Select(e => e!.GetValue<string>()));

        var viewpointId = viewpoint["id"]!.GetValue<string>();
        var bytes = new List<byte>();
        long offset = 0;
        string? sha = null;
        while (true)
        {
            var chunk = Ok(await rig.ReadImageAsync(viewpointId, offset, d.Token));
            AssertSchema("agent-viewpoint-image-chunk.json", chunk);
            sha = chunk["sha256"]!.GetValue<string>();
            bytes.AddRange(Convert.FromBase64String(chunk["dataBase64"]!.GetValue<string>()));
            if (chunk["nextOffset"] is null) break;
            offset = chunk["nextOffset"]!.GetValue<long>();
            Assert.True(bytes.Count < 100_000_000, "paging does not end");
        }

        Assert.Equal(rig.Capturer.Written, bytes.ToArray());
        Assert.Equal(Sha256Hex(rig.Capturer.Written), viewpoint["imageSha256"]!.GetValue<string>());
        Assert.Equal(viewpoint["imageSha256"]!.GetValue<string>(), sha);
        Assert.Equal(sha, Sha256Hex(bytes.ToArray()));
    }

    [Fact]
    public async Task An_epoch_change_during_the_capture_is_SNAPSHOT_STALE_and_leaves_no_image_or_viewpoint()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);
        rig.Capturer.BumpEpoch = true;

        var reply = await rig.CaptureAsync(context, View3D, d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("SNAPSHOT_STALE", reply["error"]!["code"]!.GetValue<string>());
        Assert.Null(reply["result"]);
        Assert.Equal(1, rig.Capturer.Calls);
        Assert.NotEqual(Guid.Empty, rig.Capturer.WorkId);
        // The fake really wrote the file, then both the add-in cleanup and the agent must have removed it.
        AssertNoFiles(rig.Capturer.OutputDirectory);
        AssertNoFiles(Path.Combine(rig.Root, "captures", rig.Capturer.WorkId.ToString("D")));
        AssertNoFiles(Path.Combine(rig.Root, "captures"));
        // The empty captures root above is the proof that no viewpoint is stored (a stored entry keeps its file under
        // captures\<workId>). The stale reply carries no viewpoint id, so this read only checks the NOT_FOUND contract.
        var read = await rig.ReadImageAsync(Guid.NewGuid().ToString("D"), 0, d.Token);
        Assert.False(read["ok"]!.GetValue<bool>(), read.ToJsonString());
        Assert.Equal("NOT_FOUND", read["error"]!["code"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_capture_with_the_old_view_after_the_active_view_changed_is_CONTEXT_MISMATCH_and_never_calls_the_capturer()
    {
        using var d = Deadline();
        await using var rig = await StartAsync(d.Token);
        var context = await rig.BindAsync(d.Token);

        rig.Tracker.SetActiveView(1, new ActiveViewFacts(OtherView, "Level 1", "FloorPlan", false));
        await rig.ListUntilAsync(i => i["activeView"]?["uniqueId"]?.GetValue<string>() == OtherView, "the agent never saw the new active view", d.Token);
        var fresh = (await rig.ContextAsync(d.Token))["contexts"]!.AsArray().Single()!.AsObject();

        var reply = await rig.CaptureAsync(fresh, View3D, d.Token);

        Assert.False(reply["ok"]!.GetValue<bool>(), reply.ToJsonString());
        Assert.Equal("CONTEXT_MISMATCH", reply["error"]!["code"]!.GetValue<string>());
        Assert.Equal(0, rig.Capturer.Calls);
        AssertNoFiles(Path.Combine(rig.Root, "captures"));
    }
}
