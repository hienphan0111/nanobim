using System.Diagnostics;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using NanoBIM.Agent.Hosting;
using NanoBIM.Agent.Identity;
using Xunit;

namespace NanoBIM.Agent.Tests.Hosting;

public class ProgramTests
{
    public sealed class NonWindowsFactAttribute : FactAttribute
    {
        public NonWindowsFactAttribute()
        {
            if (OperatingSystem.IsWindows()) Skip = "The isolated --sid process path is only available on non-Windows hosts.";
        }
    }

    [NonWindowsFact]
    public async Task Process_flushes_one_utf8_ready_line_then_exits_0_on_stdin_eof()
    {
        var sid = $"S-1-5-21-{Environment.ProcessId}-319";
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        start.ArgumentList.Add(typeof(AgentHost).Assembly.Location);
        start.ArgumentList.Add("--sid");
        start.ArgumentList.Add(sid);
        using var process = Process.Start(start)!;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var stderr = process.StandardError.ReadToEndAsync(deadline.Token);
        try
        {
            await process.StandardInput.WriteLineAsync("SENTINEL-SECRET");
            await process.StandardInput.FlushAsync(deadline.Token);

            // Read bytes directly: StreamReader would hide a BOM and normalize the line ending.
            var expected = Encoding.UTF8.GetBytes(
                $"{{\"event\":\"listening\",\"pipe\":{JsonSerializer.Serialize(PipeNames.PipePath(sid))}}}\n");
            var actual = new byte[expected.Length];
            var output = process.StandardOutput.BaseStream;
            await output.ReadExactlyAsync(actual, deadline.Token);
            Assert.Equal(expected, actual);
            Assert.False(process.HasExited);
            using (var client = new NamedPipeClientStream(".", PipeNames.PipeShortName(sid), PipeDirection.InOut, PipeOptions.Asynchronous))
            {
                await client.ConnectAsync(deadline.Token);
            }

            process.StandardInput.Close();
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(0, process.ExitCode);
            Assert.Equal(0, await output.ReadAsync(new byte[1], deadline.Token));
            Assert.DoesNotContain("SENTINEL", await stderr);
            using var afterExit = new NamedPipeClientStream(".", PipeNames.PipeShortName(sid));
            await Assert.ThrowsAsync<TimeoutException>(() => afterExit.ConnectAsync(500));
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
