using System.Text.Json;
using NanoBIM.Agent.Identity;
using Xunit;

namespace NanoBIM.Agent.Tests.Identity;

public class PipeNamesTests
{
    public static IEnumerable<object[]> FixtureCases()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "NanoBIM.Agent.sln")))
        {
            dir = dir.Parent;
        }
        var path = Path.Combine(dir!.Parent!.FullName, "packages", "agent-channel", "pipe-name.fixture.json");
        using var doc = JsonDocument.Parse(File.ReadAllText(path));
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            yield return new object[] { c.GetProperty("sid").GetString()!, c.GetProperty("pipeName").GetString()! };
        }
    }

    [Theory]
    [MemberData(nameof(FixtureCases))]
    public void PipePath_matches_fixture(string sid, string expected)
    {
        Assert.Equal(expected, PipeNames.PipePath(sid));
        var hash = PipeNames.SidHash(sid);
        Assert.Equal(32, hash.Length);
        Assert.Equal("mach-bim-agent-" + hash, PipeNames.PipeShortName(sid));
        Assert.Equal(@"Local\mach-bim-agent-" + hash, PipeNames.MutexName(sid));
    }

    [Theory]
    [InlineData("")]
    [InlineData("S-1-")]
    [InlineData("s-1-5-18")]
    [InlineData("S-1-5-18\n")]
    [InlineData("S-1-5-x")]
    public void Invalid_sid_throws(string sid)
    {
        Assert.Throws<ArgumentException>(() => PipeNames.PipePath(sid));
        Assert.Throws<ArgumentException>(() => PipeNames.MutexName(sid));
    }

    [Theory]
    [MemberData(nameof(FixtureCases))]
    public void Addin_pipe_uses_same_hash_with_addin_prefix(string sid, string _)
    {
        var hash = PipeNames.SidHash(sid);
        Assert.Equal("mach-bim-addin-" + hash, PipeNames.AddinPipeShortName(sid));
        Assert.Equal(@"\\.\pipe\mach-bim-addin-" + hash, PipeNames.AddinPipePath(sid));
    }

    [Theory]
    [InlineData("")]
    [InlineData("s-1-5-18")]
    [InlineData("S-1-5-18\n")]
    public void Addin_pipe_rejects_invalid_sid(string sid)
    {
        Assert.Throws<ArgumentException>(() => PipeNames.AddinPipeShortName(sid));
        Assert.Throws<ArgumentException>(() => PipeNames.AddinPipePath(sid));
    }
}
