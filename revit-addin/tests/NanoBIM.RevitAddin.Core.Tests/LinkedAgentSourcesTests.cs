using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Identity;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public class LinkedAgentSourcesTests
{
    [Fact]
    public async Task FrameCodec_round_trips_a_frame()
    {
        var frame = new JsonObject { ["type"] = "ping", ["n"] = 7 };
        using var ms = new MemoryStream();
        await FrameCodec.WriteAsync(ms, frame, CancellationToken.None);
        ms.Position = 0;
        var back = await FrameCodec.ReadAsync(ms, CancellationToken.None);
        Assert.NotNull(back);
        Assert.Equal("ping", (string?)back!["type"]);
        Assert.Equal(7, (int?)back["n"]);
    }

    // Same value asserted for this SID in packages/agent-channel/pipe-name.fixture.json,
    // which agent/tests/NanoBIM.Agent.Tests/Identity/PipeNamesTests.cs checks.
    [Fact]
    public void PipeShortName_matches_agent_fixture()
    {
        Assert.Equal("mach-bim-agent-593347bdfcc9bfa79cc97429b1142748", PipeNames.PipeShortName("S-1-5-18"));
    }
}
