using System.Diagnostics;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Tests.Support;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class PeerProcessCheckTests
{
    [Fact]
    public void Skipped_check_always_matches() =>
        Assert.True(new SkippedPeerProcessCheck().Matches(5, new ConnectionContext("c")));

    [WindowsFact]
    public void Windows_check_matches_own_pid_and_rejects_others()
    {
        var pid = Process.GetCurrentProcess().Id;
        var check = new WindowsPeerProcessCheck();
        Assert.True(check.Matches(pid, new ConnectionContext("c", pid)));
        Assert.False(check.Matches(pid + 1, new ConnectionContext("c", pid)));
        Assert.False(check.Matches(pid, new ConnectionContext("c", null)));
    }
}
