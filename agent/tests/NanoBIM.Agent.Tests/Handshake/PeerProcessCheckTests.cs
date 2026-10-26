using System.Diagnostics;
using System.IO.Pipes;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Identity;
using NanoBIM.Agent.Pipes;
using NanoBIM.Agent.Tests.Support;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class PeerProcessCheckTests
{
    [Fact]
    public void Skipped_check_always_matches() =>
        Assert.True(new SkippedPeerProcessCheck().Matches(5, new ConnectionContext("c")));

    [Fact]
    public void Windows_check_matches_own_pid_and_rejects_others()
    {
        var pid = Process.GetCurrentProcess().Id;
        var check = new WindowsPeerProcessCheck();
        Assert.True(check.Matches(pid, new ConnectionContext("c", pid)));
        Assert.False(check.Matches(pid + 1, new ConnectionContext("c", pid)));
        Assert.False(check.Matches(pid, new ConnectionContext("c", null)));
    }

    [WindowsFact]
    [Trait("Requires", "Windows")]
    public async Task Windows_check_uses_the_connected_client_pid()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var name = "hello-peer-" + Guid.NewGuid().ToString("N");
        using var server = new WindowsPipeFactory(new WindowsUserIdentity()).Create(name, true);
        using var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        await Task.WhenAll(server.WaitForConnectionAsync(deadline.Token), client.ConnectAsync(deadline.Token));
        var ctx = new ConnectionContext("c", new WindowsPeerProcessIdProvider().GetClientProcessId(server));
        var check = new WindowsPeerProcessCheck();
        Assert.True(check.Matches(Environment.ProcessId, ctx));
        Assert.False(check.Matches(Environment.ProcessId + 1, ctx));
    }
}
