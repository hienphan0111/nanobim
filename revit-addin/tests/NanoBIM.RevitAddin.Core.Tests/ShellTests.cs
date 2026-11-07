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

    public static IEnumerable<object[]> LaneYears => Lanes.Select(l => new object[] { l.Year });

    public static IEnumerable<object[]> LaneTfms => Lanes.Select(l => new object[] { l.Year, l.Tfm });

    public static IEnumerable<object[]> LaneVersions => Lanes.Select(l => new object[] { l.Year, l.Version });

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
    [MemberData(nameof(LaneTfms))]
    public void Lane_project_has_expected_identity(string year, string tfm)
    {
        Assert.True(File.Exists(LaneCsproj(year)));
        var project = LaneProject(year);
        Assert.Equal(tfm, Prop(project, "TargetFramework"));
        Assert.Equal("NanoBIM.RevitAddin", Prop(project, "AssemblyName"));
        Assert.Equal("NanoBIM.RevitAddin", Prop(project, "RootNamespace"));
        Assert.Equal("true", Prop(project, "EnableWindowsTargeting"));
    }

    [Theory]
    [MemberData(nameof(LaneVersions))]
    public void Lane_pins_Revit_packages_and_keeps_them_out_of_the_output(string year, string version)
    {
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
    [MemberData(nameof(LaneYears))]
    public void Lane_links_shared_sources_and_owns_no_App(string year)
    {
        var project = LaneProject(year);

        var compiles = project.Descendants("Compile").ToList();
        Assert.Equal(6, compiles.Count);
        foreach (var file in new[] { "App.cs", "DocumentEvents.cs", "RevitSnapshotReader.cs", "RevitViewCapturer.cs", "RevitViewFocuser.cs", "SnapshotEventHandler.cs" })
        {
            var compile = Assert.Single(compiles, c => (string?)c.Attribute("Link") == file);
            Assert.Equal(@"..\..\NanoBIM.RevitAddin.Shared\" + file, (string?)compile.Attribute("Include"));
        }

        var none = project.Descendants("None").Single();
        Assert.Equal(@"..\..\NanoBIM.RevitAddin.Shared\NanoBIM.RevitAddin.addin", (string?)none.Attribute("Include"));
        Assert.Equal("NanoBIM.RevitAddin.addin", (string?)none.Attribute("Link"));
        Assert.Equal("PreserveNewest", (string?)none.Attribute("CopyToOutputDirectory"));

        Assert.False(File.Exists(Path.Combine(LaneDir(year), "App.cs")));
    }

    [Theory]
    [MemberData(nameof(LaneYears))]
    public void Lane_output_has_no_Revit_dlls(string year)
    {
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

    private static readonly string[] AppEvents =
    {
        "DocumentOpened", "DocumentCreated", "DocumentClosing", "DocumentClosed", "DocumentSavedAs", "DocumentChanged",
    };

    private static string DocumentEventsSource() => File.ReadAllText(Path.Combine(SharedDir(), "DocumentEvents.cs"));

    [Fact]
    public void Every_document_event_is_subscribed_and_unsubscribed_in_Dispose()
    {
        var source = DocumentEventsSource();
        var disposeStart = source.IndexOf("public void Dispose()", StringComparison.Ordinal);
        Assert.True(disposeStart >= 0);
        var dispose = source.Substring(disposeStart);
        var ctor = source.Substring(0, disposeStart);
        var events = AppEvents.Select(e => "_app." + e).Append("_ui.ViewActivated").ToList();
        Assert.Equal(7, events.Count);
        foreach (var ev in events)
        {
            Assert.Matches(Regex.Escape(ev) + @"\s*\+=", ctor);
            Assert.Matches(Regex.Escape(ev) + @"\s*-=", dispose);
        }

        // App disposes the holder (unsubscribing) before cancelling the link.
        var app = File.ReadAllText(Path.Combine(SharedDir(), "App.cs"));
        var shutdown = app.Substring(app.IndexOf("OnShutdown", StringComparison.Ordinal));
        var dispIdx = shutdown.IndexOf("_events?.Dispose()", StringComparison.Ordinal);
        Assert.True(dispIdx >= 0);
        Assert.True(dispIdx < shutdown.IndexOf("_cts?.Cancel()", StringComparison.Ordinal));
    }

    [Fact]
    public void Document_handles_use_Revit_document_equality_not_reference_identity()
    {
        // Revit returns distinct wrapper instances for one open document; only Document.Equals/GetHashCode identify it.
        var source = DocumentEventsSource();
        Assert.DoesNotContain("ConditionalWeakTable", source, StringComparison.Ordinal);
        Assert.DoesNotContain("ReferenceEquals", source, StringComparison.Ordinal);
        Assert.Matches(@"Dictionary<Document,\s*int>\s+_handles", source);
    }

    [Fact]
    public void Document_closed_removes_only_after_a_successful_close()
    {
        // DocumentClosed is raised even when the close failed or was cancelled.
        var source = DocumentEventsSource();
        var start = source.IndexOf("private void OnClosed(", StringComparison.Ordinal);
        Assert.True(start >= 0);
        var body = source.Substring(start, source.IndexOf("});", start, StringComparison.Ordinal) - start);
        var check = body.IndexOf("RevitAPIEventStatus.Succeeded", StringComparison.Ordinal);
        Assert.True(check >= 0);
        Assert.True(check < body.IndexOf("_tracker.Remove(", StringComparison.Ordinal));
    }

    [Fact]
    public void Document_event_handlers_do_not_block_or_do_io()
    {
        var source = DocumentEventsSource();
        foreach (var banned in new[] { "Wait(", ".Result", "File.", "Pipe", "Thread.Sleep", "GetAwaiter" })
        {
            Assert.DoesNotContain(banned, source, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void View_activation_records_view_facts_guarded_and_keeps_no_Revit_view()
    {
        var source = DocumentEventsSource();
        var start = source.IndexOf("private void OnViewActivated(", StringComparison.Ordinal);
        Assert.True(start >= 0);
        var handler = source.Substring(start, source.IndexOf('\n', start) - start);
        Assert.Contains("=> Guarded(", handler, StringComparison.Ordinal);
        Assert.Contains("_tracker.SetActiveView(", handler, StringComparison.Ordinal);
        Assert.Contains("e.CurrentActiveView", handler, StringComparison.Ordinal);

        // Open/create/save-as also report the active view, but only for the document in the active window.
        var upsert = source.Substring(source.IndexOf("private void UpsertIfSucceeded(", StringComparison.Ordinal));
        upsert = upsert.Substring(0, upsert.IndexOf("\n    }", StringComparison.Ordinal));
        Assert.Contains("ActiveUIDocument", upsert, StringComparison.Ordinal);
        Assert.Contains(".Document.Equals(doc)", upsert, StringComparison.Ordinal);
        Assert.Contains("_tracker.SetActiveView(", upsert, StringComparison.Ordinal);

        // Only strings reach the tracker: no Revit view or UI object is held in a field.
        Assert.DoesNotMatch(@"private\s+(readonly\s+)?(View|UIDocument|UIApplication)\??\s+_", source);
    }

    [Fact]
    public void App_has_no_Core_typed_field_for_document_events()
    {
        var app = File.ReadAllText(Path.Combine(SharedDir(), "App.cs"));
        Assert.Matches(@"private IDisposable\? _events;", app);
        Assert.DoesNotMatch(@"private\s+(readonly\s+)?(DocumentEvents|DocumentTracker)", app);
    }

    [Fact]
    public void ExternalEvent_is_created_in_OnStartup_path_and_Execute_catches_everything()
    {
        var app = File.ReadAllText(Path.Combine(SharedDir(), "App.cs"));
        Assert.Contains("ExternalEvent.Create(", app, StringComparison.Ordinal);
        var handler = File.ReadAllText(Path.Combine(SharedDir(), "SnapshotEventHandler.cs"));
        var start = handler.IndexOf("public void Execute(", StringComparison.Ordinal);
        Assert.True(start >= 0);
        var body = handler.Substring(start, handler.IndexOf("public string GetName", start, StringComparison.Ordinal) - start);
        Assert.Matches(@"catch\s*\(Exception\)", body);
        Assert.Contains("RunSlice(", body, StringComparison.Ordinal);
    }

    [Fact]
    public void Shared_sources_never_use_IntegerValue()
    {
        foreach (var file in Directory.GetFiles(SharedDir(), "*.cs"))
        {
            Assert.DoesNotContain("IntegerValue", File.ReadAllText(file), StringComparison.Ordinal);
        }
    }

    [Fact]
    public void RevitViewCapturer_never_opens_a_transaction()
    {
        var source = File.ReadAllText(Path.Combine(SharedDir(), "RevitViewCapturer.cs"));
        Assert.DoesNotContain("Transaction", source, StringComparison.Ordinal);
    }

    [Fact]
    public void Focus_geometry_reads_are_guarded_with_zoom_after_selection()
    {
        var source = File.ReadAllText(Path.Combine(SharedDir(), "RevitViewFocuser.cs"));
        var helperStart = source.IndexOf("private void TryZoom", StringComparison.Ordinal);
        Assert.True(helperStart > 0);
        var focus = source[..helperStart];
        Assert.DoesNotContain("get_BoundingBox", focus, StringComparison.Ordinal);
        Assert.True(focus.IndexOf("Selection.SetElementIds", StringComparison.Ordinal) <
                    focus.IndexOf("TryZoom(uidoc", StringComparison.Ordinal));

        var helper = source[helperStart..];
        var guardedStart = helper.IndexOf("try", StringComparison.Ordinal);
        var catchStart = helper.IndexOf("catch (Exception ex)", StringComparison.Ordinal);
        Assert.True(guardedStart > 0 && catchStart > guardedStart);
        var guarded = helper[guardedStart..catchStart];
        Assert.Contains("get_BoundingBox", guarded, StringComparison.Ordinal);
        Assert.Contains("FocusZoom.ZoomTarget", guarded, StringComparison.Ordinal);
        Assert.Contains("ZoomAndCenterRectangle", guarded, StringComparison.Ordinal);
        Assert.Contains("focus.zoom_failed", helper[catchStart..], StringComparison.Ordinal);
        Assert.DoesNotContain("throw", helper[catchStart..], StringComparison.Ordinal);
    }

    [Fact]
    public void RevitViewFocuser_is_read_only_and_keeps_no_revit_object()
    {
        var source = File.ReadAllText(Path.Combine(SharedDir(), "RevitViewFocuser.cs"));
        foreach (var banned in new[]
                 { "Transaction", "SubTransaction", "TransactionGroup", "SetOrientation", "OpenAndActivateDocument", "OpenDocumentFile", "ShowElements" })
        {
            Assert.DoesNotContain(banned, source, StringComparison.Ordinal);
        }

        var fieldTypes = System.Text.RegularExpressions.Regex.Matches(source, @"^\s*(?:private|internal|public|protected)\s+(?:static\s+)?(?:readonly\s+)?([\w<>?,. ]+?)\s+_?\w+\s*(?:;|=)", System.Text.RegularExpressions.RegexOptions.Multiline);
        Assert.NotEmpty(fieldTypes);
        foreach (System.Text.RegularExpressions.Match m in fieldTypes)
        {
            var type = m.Groups[1].Value;
            Assert.DoesNotMatch(@"\b(Document|UIDocument|View|UIView|Element|ElementId|Selection|XYZ|BoundingBoxXYZ|UIApplication)\b", type.StartsWith("Func<", StringComparison.Ordinal) ? "" : type);
        }
    }
}
