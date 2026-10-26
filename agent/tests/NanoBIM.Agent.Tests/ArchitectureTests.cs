using System.Reflection;
using Xunit;

namespace NanoBIM.Agent.Tests;

public class ArchitectureTests
{
    [Fact]
    public void Agent_never_references_Revit_or_Autodesk_assemblies()
    {
        var agent = Assembly.Load("NanoBIM.Agent");
        var forbidden = agent.GetReferencedAssemblies()
            .Select(a => a.Name ?? string.Empty)
            .Where(n => n.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase)
                || n.StartsWith("Autodesk.", StringComparison.OrdinalIgnoreCase))
            .ToList();
        Assert.Empty(forbidden);
    }

    [Fact]
    public void Agent_projects_have_no_Revit_or_Autodesk_references()
    {
        var src = FindSrcDirectory();
        var offenders = Directory.EnumerateFiles(src, "*.csproj", SearchOption.AllDirectories)
            .SelectMany(f => File.ReadAllLines(f))
            .Where(l => l.Contains("RevitAPI", StringComparison.OrdinalIgnoreCase)
                || l.Contains("Autodesk.", StringComparison.OrdinalIgnoreCase))
            .ToList();
        Assert.Empty(offenders);
    }

    [Fact]
    public void Runtime_triggered_cancellation_is_marked_as_infrastructure_in_Channel()
    {
        var channel = Path.Combine(FindSrcDirectory(), "NanoBIM.Agent", "Channel");
        var offenders = new List<string>();
        foreach (var file in Directory.EnumerateFiles(channel, "*.cs", SearchOption.AllDirectories))
        {
            var lines = File.ReadAllLines(file);
            for (var i = 0; i < lines.Length; i++)
            {
                var code = lines[i].Split("//")[0];
                if (!code.Contains("CancelAfter(") && !code.Contains("CreateLinkedTokenSource(")) continue;
                var marked = lines[i].Contains("// cancel-owned: infrastructure")
                    || (i > 0 && lines[i - 1].Contains("// cancel-owned: infrastructure"));
                if (!marked) offenders.Add($"{Path.GetFileName(file)}:{i + 1}");
            }
        }
        Assert.Empty(offenders);
    }

    private static string FindSrcDirectory()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "NanoBIM.Agent.sln")))
        {
            dir = dir.Parent;
        }
        return dir is null
            ? throw new DirectoryNotFoundException("agent/NanoBIM.Agent.sln not found above test output")
            : Path.Combine(dir.FullName, "src");
    }
}
