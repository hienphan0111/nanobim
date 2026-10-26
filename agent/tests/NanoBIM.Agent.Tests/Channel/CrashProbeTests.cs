using System.Diagnostics;
using System.Reflection;
using Xunit;

namespace NanoBIM.Agent.Tests.Channel;

/// <summary>Each scenario runs in a child process: an exception escaping on a timer thread would kill it.</summary>
public class CrashProbeTests
{
    private static async Task<(int Exit, string Out)> RunProbeAsync(string name)
    {
        var dll = Assembly.GetExecutingAssembly().Location;
        var psi = new ProcessStartInfo("dotnet") { RedirectStandardOutput = true, RedirectStandardError = true };
        psi.ArgumentList.Add(dll);
        psi.ArgumentList.Add("probe");
        psi.ArgumentList.Add(name);
        using var p = Process.Start(psi)!;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var stdout = p.StandardOutput.ReadToEndAsync(cts.Token);
        var stderr = p.StandardError.ReadToEndAsync(cts.Token);
        await p.WaitForExitAsync(cts.Token);
        return (p.ExitCode, (await stdout) + (await stderr));
    }

    [Fact]
    public async Task Hello_timeout_with_a_throwing_cancellation_callback_does_not_crash()
    {
        var (exit, output) = await RunProbeAsync("hello-timeout");
        Assert.Equal(0, exit);
        Assert.Contains("reason=HelloRejected:DEADLINE_EXCEEDED", output);
    }

    [Fact]
    public async Task Caller_cancel_after_hello_with_a_throwing_callback_does_not_crash_and_drains_the_handler()
    {
        var (exit, output) = await RunProbeAsync("caller-cancel");
        Assert.Equal(0, exit);
        Assert.Contains("reason=Cancelled;handlerFinished=True", output);
    }

    [Fact]
    public async Task Request_deadline_with_a_throwing_callback_replies_once_and_drains_the_handler()
    {
        var (exit, output) = await RunProbeAsync("request-deadline");
        Assert.Equal(0, exit);
        Assert.Contains("code=DEADLINE_EXCEEDED;", output);
        Assert.Contains("handlerFinished=True", output);
    }
}
