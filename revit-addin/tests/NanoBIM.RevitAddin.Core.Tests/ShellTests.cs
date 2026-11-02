using System.Text.RegularExpressions;
using System.Xml.Linq;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public class ShellTests
{
    private static readonly (string Year, string Tfm, string Version)[] Lanes =
    {
        ("2022", "net48", "2022.1.80"),
        ("2024", "net48", "2024.3.60"),
        ("2025", "net8.0-windows", "2025.4.60"),
        ("2026", "net8.0-windows", "2026.4.10"),
        ("2027", "net10.0-windows", "2027.3.0"),
    };

    public static IEnumerable<object[]> LaneData => Lanes.Select(l => new object[] { l.Year, l.Tfm, l.Version });

    private static string AddinRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "src", "NanoBIM.RevitAddin.Shared")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        return dir!.FullName;
    }

    private static string SharedDir() => Path.Combine(AddinRoot(), "src", "NanoBIM.RevitAddin.Shared");

    private static string LaneDir(string year) => Path.Combine(AddinRoot(), "src", "lanes", "R" + year);

    private static string LaneCsproj(string year) => Path.Combine(LaneDir(year), $"NanoBIM.RevitAddin.R{year}.csproj");

    private static XElement LaneProject(string year) => XDocument.Load(LaneCsproj(year)).Root!;

    private static string Prop(XElement project, string name) =>
        project.Elements("PropertyGroup").Elements(name).Select(e => e.Value).Single();

    [Fact]
    public void Addin_manifest_is_well_formed()
    {
        var path = Path.Combine(SharedDir(), "NanoBIM.RevitAddin.addin");
        var addIn = XDocument.Load(path).Root!.Elements("AddIn").Single();

        Assert.Equal("Application", (string?)addIn.Attribute("Type"));
        Assert.Equal("NanoBIM.RevitAddin.dll", (string?)addIn.Element("Assembly"));
        Assert.Equal("MACHBIM", (string?)addIn.Element("VendorId"));
        Assert.False(string.IsNullOrWhiteSpace((string?)addIn.Element("VendorDescription")));
        var id = (string?)addIn.Element("AddInId");
        Assert.True(Guid.TryParse(id, out var guid));
        Assert.NotEqual(Guid.Empty, guid);

        // Checked as text on purpose: the shell assembly is never loaded here.
        var source = File.ReadAllText(Path.Combine(SharedDir(), "App.cs"));
        var ns = Regex.Match(source, @"^namespace\s+([\w.]+);", RegexOptions.Multiline).Groups[1].Value;
        var cls = Regex.Match(source, @"class\s+(\w+)\s*:\s*IExternalApplication").Groups[1].Value;
        Assert.Equal(ns + "." + cls, (string?)addIn.Element("FullClassName"));
    }

    [Theory]
    [MemberData(nameof(LaneData))]
    public void Lane_project_has_expected_identity(string year, string tfm, string version)
    {
        Assert.NotEmpty(version);
        Assert.True(File.Exists(LaneCsproj(year)));
        var project = LaneProject(year);
        Assert.Equal(tfm, Prop(project, "TargetFramework"));
        Assert.Equal("NanoBIM.RevitAddin", Prop(project, "AssemblyName"));
        Assert.Equal("NanoBIM.RevitAddin", Prop(project, "RootNamespace"));
        Assert.Equal("true", Prop(project, "EnableWindowsTargeting"));
    }

    [Theory]
    [MemberData(nameof(LaneData))]
    public void Lane_pins_Revit_packages_and_keeps_them_out_of_the_output(string year, string tfm, string version)
    {
        Assert.NotEmpty(tfm);
        var refs = LaneProject(year).Descendants("PackageReference")
            .Where(r => ((string?)r.Attribute("Include"))!.StartsWith("Nice3point.", StringComparison.Ordinal))
            .ToList();
        Assert.Equal(
            new[] { "Nice3point.Revit.Api.RevitAPI", "Nice3point.Revit.Api.RevitAPIUI" },
            refs.Select(r => (string?)r.Attribute("Include")).OrderBy(n => n, StringComparer.Ordinal));
        foreach (var r in refs)
        {
            Assert.Equal(version, (string?)r.Attribute("VersionOverride"));
            Assert.Equal("all", (string?)r.Attribute("PrivateAssets"));
            Assert.Equal("runtime", (string?)r.Attribute("ExcludeAssets"));
        }
    }

    [Fact]
    public void Only_the_lane_projects_reference_the_Revit_API_packages()
    {
        var root = AddinRoot();
        var projects = Directory.GetFiles(Path.Combine(root, "src"), "*.csproj", SearchOption.AllDirectories)
            .Concat(Directory.GetFiles(Path.Combine(root, "tests"), "*.csproj", SearchOption.AllDirectories))
            .Where(p => !p.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}"))
            .ToList();

        var referencing = projects
            .Where(p => File.ReadAllText(p).Contains("Nice3point.", StringComparison.Ordinal))
            .OrderBy(p => p, StringComparer.Ordinal)
            .ToList();
        Assert.Equal(Lanes.Select(l => LaneCsproj(l.Year)).OrderBy(p => p, StringComparer.Ordinal), referencing);

        foreach (var file in Directory.GetFiles(SharedDir()))
        {
            Assert.DoesNotContain("Nice3point.", File.ReadAllText(file), StringComparison.Ordinal);
        }
    }

    [Theory]
    [MemberData(nameof(LaneData))]
    public void Lane_links_shared_sources_and_owns_no_App(string year, string tfm, string version)
    {
        Assert.NotEmpty(tfm);
        Assert.NotEmpty(version);
        var project = LaneProject(year);

        var compile = project.Descendants("Compile").Single();
        Assert.Equal(@"..\..\NanoBIM.RevitAddin.Shared\App.cs", (string?)compile.Attribute("Include"));
        Assert.Equal("App.cs", (string?)compile.Attribute("Link"));

        var none = project.Descendants("None").Single();
        Assert.Equal(@"..\..\NanoBIM.RevitAddin.Shared\NanoBIM.RevitAddin.addin", (string?)none.Attribute("Include"));
        Assert.Equal("NanoBIM.RevitAddin.addin", (string?)none.Attribute("Link"));
        Assert.Equal("PreserveNewest", (string?)none.Attribute("CopyToOutputDirectory"));

        Assert.False(File.Exists(Path.Combine(LaneDir(year), "App.cs")));
    }

    [Theory]
    [MemberData(nameof(LaneData))]
    public void Lane_output_has_no_Revit_dlls(string year, string tfm, string version)
    {
        Assert.NotEmpty(tfm);
        Assert.NotEmpty(version);
        var bin = Path.Combine(LaneDir(year), "bin");
        if (!Directory.Exists(bin))
        {
            return; // lane not built in this layout; the csproj assertions above still hold
        }
        var offenders = Directory.GetFiles(bin, "*.dll", SearchOption.AllDirectories)
            .Select(Path.GetFileName)
            .Where(n => n!.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase) || n.Equals("AdWindows.dll", StringComparison.OrdinalIgnoreCase));
        Assert.Empty(offenders);
    }

    [Fact]
    public void Solution_lists_every_lane_and_not_the_old_shell()
    {
        var sln = File.ReadAllText(Path.Combine(AddinRoot(), "..", "agent", "NanoBIM.Agent.sln"));
        foreach (var lane in Lanes)
        {
            Assert.Contains($@"src\lanes\R{lane.Year}\NanoBIM.RevitAddin.R{lane.Year}.csproj", sln, StringComparison.Ordinal);
        }
        Assert.DoesNotContain(@"src\NanoBIM.RevitAddin\NanoBIM.RevitAddin.csproj", sln, StringComparison.Ordinal);
    }

    [Fact]
    public void Central_package_props_no_longer_claim_a_single_lane()
    {
        var text = File.ReadAllText(Path.Combine(AddinRoot(), "Directory.Packages.props"));
        Assert.DoesNotContain("shortcut: only the Revit 2025 lane", text, StringComparison.Ordinal);
    }
}
