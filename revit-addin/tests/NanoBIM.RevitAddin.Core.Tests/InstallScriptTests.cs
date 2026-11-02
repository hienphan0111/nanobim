extern alias agent;

using System.Text.RegularExpressions;
using agent::NanoBIM.Agent.Methods;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public class InstallScriptTests
{
    private static string AddinRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "scripts", "install-dev.ps1")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        return dir!.FullName;
    }

    private static string Script() => File.ReadAllText(Path.Combine(AddinRoot(), "scripts", "install-dev.ps1"));

    private static int[] ParseAllowlist()
    {
        var m = Regex.Match(Script(), @"\[ValidateSet\(([^)]*)\)\]\s*\[string\]\$Year");
        Assert.True(m.Success, "Year ValidateSet not found");
        return Regex.Matches(m.Groups[1].Value, @"\d{4}").Select(x => int.Parse(x.Value)).OrderBy(x => x).ToArray();
    }

    [Fact]
    public void Allowlist_equals_agent_matrix() =>
        Assert.Equal(LocalContextMethods.SupportedRevitMajors.OrderBy(x => x).ToArray(), ParseAllowlist());

    [Fact]
    public void Allowlist_equals_lane_folders()
    {
        var lanes = Directory.GetDirectories(Path.Combine(AddinRoot(), "src", "lanes"))
            .Select(d => Path.GetFileName(d)!)
            .Where(n => Regex.IsMatch(n, @"^R\d{4}$"))
            .Select(n => int.Parse(n[1..])).OrderBy(x => x).ToArray();
        Assert.Equal(lanes, ParseAllowlist());
    }

    [Fact]
    public void Script_targets_addins_folder_and_nested_assembly()
    {
        var s = Script();
        Assert.Contains(@"Autodesk\Revit\Addins\", s, StringComparison.Ordinal);
        Assert.Contains(@"<Assembly>NanoBIM\NanoBIM.RevitAddin.dll</Assembly>", s, StringComparison.Ordinal);
    }

    [Fact]
    public void Script_checks_running_revit_path() =>
        Assert.Contains(@"Program Files\Autodesk\Revit ", Script(), StringComparison.Ordinal);

    // The sandbox has no PowerShell, so guard the one parse error a text check can catch:
    // "$name:" followed by a non-name character is an invalid scope-qualified reference and stops the whole script.
    [Fact]
    public void Script_has_no_colon_terminated_variable_reference() =>
        Assert.DoesNotMatch(@"\$[A-Za-z_]\w*:(?![\w{])", Script());

    [Fact]
    public void Readme_mentions_every_year_and_script()
    {
        var readme = File.ReadAllText(Path.Combine(AddinRoot(), "README.md"));
        Assert.Contains("install-dev.ps1", readme, StringComparison.Ordinal);
        foreach (var y in LocalContextMethods.SupportedRevitMajors)
        {
            Assert.Contains(y.ToString(), readme, StringComparison.Ordinal);
        }
    }
}
