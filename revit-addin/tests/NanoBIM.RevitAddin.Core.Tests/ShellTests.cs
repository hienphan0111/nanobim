using System.Xml.Linq;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public class ShellTests
{
    private static string AddinRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "src", "NanoBIM.RevitAddin")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        return dir!.FullName;
    }

    [Fact]
    public void Addin_manifest_is_well_formed()
    {
        var path = Path.Combine(AddinRoot(), "src", "NanoBIM.RevitAddin", "NanoBIM.RevitAddin.addin");
        var addIn = XDocument.Load(path).Root!.Elements("AddIn").Single();

        Assert.Equal("Application", (string?)addIn.Attribute("Type"));
        Assert.Equal("NanoBIM.RevitAddin.dll", (string?)addIn.Element("Assembly"));
        Assert.Equal("MACHBIM", (string?)addIn.Element("VendorId"));
        Assert.False(string.IsNullOrWhiteSpace((string?)addIn.Element("VendorDescription")));
        var id = (string?)addIn.Element("AddInId");
        Assert.True(Guid.TryParse(id, out var guid));
        Assert.NotEqual(Guid.Empty, guid);

        // Checked as text on purpose: the shell assembly is never loaded here.
        var source = File.ReadAllText(Path.Combine(AddinRoot(), "src", "NanoBIM.RevitAddin", "App.cs"));
        var ns = System.Text.RegularExpressions.Regex.Match(source, @"^namespace\s+([\w.]+);", System.Text.RegularExpressions.RegexOptions.Multiline).Groups[1].Value;
        var cls = System.Text.RegularExpressions.Regex.Match(source, @"class\s+(\w+)\s*:\s*IExternalApplication").Groups[1].Value;
        Assert.Equal(ns + "." + cls, (string?)addIn.Element("FullClassName"));
    }

    [Fact]
    public void Shell_output_has_no_Revit_dlls()
    {
        var bin = Path.Combine(AddinRoot(), "src", "NanoBIM.RevitAddin", "bin");
        if (!Directory.Exists(bin))
        {
            return; // shell not built in this layout; the csproj assertions below still hold
        }
        var offenders = Directory.GetFiles(bin, "*.dll", SearchOption.AllDirectories)
            .Select(Path.GetFileName)
            .Where(n => n!.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase) || n.Equals("AdWindows.dll", StringComparison.OrdinalIgnoreCase));
        Assert.Empty(offenders);
    }

    [Fact]
    public void Only_the_shell_references_the_Revit_API_packages()
    {
        var root = AddinRoot();
        var shell = Path.Combine(root, "src", "NanoBIM.RevitAddin", "NanoBIM.RevitAddin.csproj");
        var projects = Directory.GetFiles(Path.Combine(root, "src"), "*.csproj", SearchOption.AllDirectories)
            .Concat(Directory.GetFiles(Path.Combine(root, "tests"), "*.csproj", SearchOption.AllDirectories))
            .ToList();
        Assert.Contains(shell, projects);

        var referencing = projects
            .Where(p => File.ReadAllText(p).Contains("Nice3point.", StringComparison.Ordinal))
            .ToList();
        Assert.Equal(new[] { shell }, referencing);
    }

    [Fact]
    public void Shell_csproj_keeps_Revit_packages_out_of_the_output()
    {
        var text = File.ReadAllText(Path.Combine(AddinRoot(), "src", "NanoBIM.RevitAddin", "NanoBIM.RevitAddin.csproj"));
        foreach (var pkg in new[] { "Nice3point.Revit.Api.RevitAPI\"", "Nice3point.Revit.Api.RevitAPIUI\"" })
        {
            var line = text.Split('\n').Single(l => l.Contains(pkg, StringComparison.Ordinal));
            Assert.Contains("PrivateAssets=\"all\"", line, StringComparison.Ordinal);
            Assert.Contains("ExcludeAssets=\"runtime\"", line, StringComparison.Ordinal);
        }
    }
}
