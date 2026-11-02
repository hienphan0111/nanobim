using NanoBIM.Agent.Channel;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public class ArchitectureTests
{
    [Fact]
    public void Core_assembly_does_not_reference_Revit()
    {
        var refs = typeof(FrameCodec).Assembly.GetReferencedAssemblies()
            .Select(a => a.Name ?? "")
            .Where(n => n.StartsWith("RevitAPI", StringComparison.Ordinal) || n.StartsWith("Autodesk.", StringComparison.Ordinal));
        Assert.Empty(refs);
    }

    [Fact]
    public void Core_csproj_does_not_mention_Revit()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "src", "NanoBIM.RevitAddin.Core")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        var csproj = Directory.GetFiles(Path.Combine(dir!.FullName, "src", "NanoBIM.RevitAddin.Core"), "*.csproj").Single();
        var text = File.ReadAllText(csproj);
        Assert.DoesNotContain("RevitAPI", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Autodesk.", text, StringComparison.Ordinal);
    }
}
