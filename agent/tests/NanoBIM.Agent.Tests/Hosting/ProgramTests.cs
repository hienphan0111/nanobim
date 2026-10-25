using System.Diagnostics;
using NanoBIM.Agent.Hosting;
using Xunit;

namespace NanoBIM.Agent.Tests.Hosting;

public class ProgramTests
{
    public static IEnumerable<object[]> InvalidArguments()
    {
        yield return new object[] { new[] { "--sid" } };
        yield return new object[] { new[] { "--unknown", "S-1-5-18" } };
        yield return new object[] { new[] { "--sid", "S-1-5-18", "extra" } };
        foreach (var sid in new[] { "", "S-1-", "s-1-5-18", "S-1-5-18\n", "S-1-5-x" })
        {
            yield return new object[] { new[] { "--sid", sid } };
        }
        yield return new object[] { OperatingSystem.IsWindows() ? new[] { "--sid", "S-1-5-18" } : Array.Empty<string>() };
    }

    [Theory]
    [MemberData(nameof(InvalidArguments))]
    public async Task Invalid_arguments_exit_2_with_one_usage_line(string[] args)
    {
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        start.ArgumentList.Add(typeof(AgentHost).Assembly.Location);
        foreach (var arg in args)
        {
            start.ArgumentList.Add(arg);
        }
        using var process = Process.Start(start)!;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var stdout = process.StandardOutput.ReadToEndAsync(deadline.Token);
        var stderr = process.StandardError.ReadToEndAsync(deadline.Token);
        try
        {
            await process.WaitForExitAsync(deadline.Token);
            Assert.Equal(2, process.ExitCode);
            Assert.Equal(string.Empty, await stdout);
            var usage = OperatingSystem.IsWindows()
                ? "usage: NanoBIM.Agent  (no arguments on Windows)"
                : "usage: NanoBIM.Agent --sid <SID>  (--sid is only accepted on non-Windows hosts)";
            Assert.Equal(usage + Environment.NewLine, await stderr);
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            }
        }
    }
}
