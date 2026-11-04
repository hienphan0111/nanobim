using NanoBIM.RevitAddin.Core.Documents;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class DocumentKeyDeriverTests
{
    private static readonly Guid Session = Guid.Parse("11111111-2222-3333-4444-555555555555");
    private static readonly Guid P = Guid.Parse("AAAAAAAA-0000-0000-0000-000000000001");
    private static readonly Guid M = Guid.Parse("BBBBBBBB-0000-0000-0000-000000000002");
    private int _n;

    private DerivedIdentity? Run(DocumentFacts f) => DocumentKeyDeriver.Derive(f, Session, () => ++_n);

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public void Family_and_linked_are_excluded_even_if_cloud_or_workshared(bool family, bool linked)
    {
        var f = new DocumentFacts { IsFamilyDocument = family, IsLinked = linked, IsModelInCloud = true, CloudProjectGuid = P, CloudModelGuid = M, IsWorkshared = true, WorksharingCentralGuid = P };
        Assert.Null(Run(f));
    }

    [Fact]
    public void Cloud_wins_over_workshared()
    {
        var r = Run(new DocumentFacts { IsModelInCloud = true, CloudProjectGuid = P, CloudModelGuid = M, IsWorkshared = true, WorksharingCentralGuid = P, Title = "T" })!;
        Assert.Equal("cloud:aaaaaaaa-0000-0000-0000-000000000001/bbbbbbbb-0000-0000-0000-000000000002", r.DocumentKey);
        Assert.Equal("CLOUD", r.IdentityKind.ToWire());
    }

    [Fact]
    public void Workshared_wins_over_standalone()
    {
        var r = Run(new DocumentFacts { IsWorkshared = true, WorksharingCentralGuid = M, PathName = "C:\\x.rvt", ProjectInformationUniqueId = "u1" })!;
        Assert.Equal("central:bbbbbbbb-0000-0000-0000-000000000002", r.DocumentKey);
        Assert.Equal("CENTRAL", r.IdentityKind.ToWire());
    }

    [Fact]
    public void Saved_is_standalone()
    {
        var r = Run(new DocumentFacts { PathName = "C:\\x.rvt", ProjectInformationUniqueId = "u1" })!;
        Assert.Equal("standalone:u1", r.DocumentKey);
        Assert.Equal("STANDALONE", r.IdentityKind.ToWire());
    }

    [Fact]
    public void Unsaved_is_session_with_increasing_counter()
    {
        var a = Run(new DocumentFacts())!;
        var b = Run(new DocumentFacts())!;
        Assert.Equal($"session:{Session}:1", a.DocumentKey);
        Assert.Equal($"session:{Session}:2", b.DocumentKey);
        Assert.Equal("SESSION_ONLY", a.IdentityKind.ToWire());
    }

    [Fact]
    public void Same_title_or_path_with_different_unique_id_differ()
    {
        var a = Run(new DocumentFacts { Title = "Same", PathName = "C:\\same.rvt", ProjectInformationUniqueId = "u1" })!;
        var b = Run(new DocumentFacts { Title = "Same", PathName = "C:\\same.rvt", ProjectInformationUniqueId = "u2" })!;
        Assert.NotEqual(a.DocumentKey, b.DocumentKey);
    }

    [Fact]
    public void Keys_never_contain_path_or_title()
    {
        const string path = "C:\\SENTINEL_PATH\\a.rvt";
        const string title = "SENTINEL_TITLE";
        var facts = new[]
        {
            new DocumentFacts { Title = title, PathName = path, IsModelInCloud = true, CloudProjectGuid = P, CloudModelGuid = M },
            new DocumentFacts { Title = title, PathName = path, IsWorkshared = true, WorksharingCentralGuid = M },
            new DocumentFacts { Title = title, PathName = path, ProjectInformationUniqueId = "u1" },
            new DocumentFacts { Title = title, PathName = path },
            new DocumentFacts { Title = title },
        };
        foreach (var f in facts)
        {
            var key = Run(f)!.DocumentKey;
            Assert.DoesNotContain("SENTINEL", key);
        }
    }

    public static TheoryData<DocumentFacts> MissingIdentity => new()
    {
        new DocumentFacts { IsModelInCloud = true, CloudModelGuid = M },
        new DocumentFacts { IsModelInCloud = true, CloudProjectGuid = P },
        new DocumentFacts { IsModelInCloud = true, CloudProjectGuid = Guid.Empty, CloudModelGuid = M },
        new DocumentFacts { IsWorkshared = true },
        new DocumentFacts { IsWorkshared = true, WorksharingCentralGuid = Guid.Empty },
        new DocumentFacts { PathName = "C:\\x.rvt" },
        new DocumentFacts { PathName = "C:\\x.rvt", ProjectInformationUniqueId = "" },
    };

    [Theory]
    [MemberData(nameof(MissingIdentity))]
    public void Missing_identity_falls_to_session_only(DocumentFacts f)
    {
        var r = Run(f)!;
        Assert.Equal("SESSION_ONLY", r.IdentityKind.ToWire());
        Assert.StartsWith("session:", r.DocumentKey);
    }

    [Fact]
    public void Empty_title_gets_placeholder()
    {
        Assert.Equal("(không tên)", Run(new DocumentFacts { Title = "" })!.DisplayName);
        Assert.Equal("(không tên)", Run(new DocumentFacts { Title = null })!.DisplayName);
    }

    [Fact]
    public void Title_clamp_does_not_split_surrogate_pair_at_255()
    {
        var title = new string('a', 254) + "\U0001F600" + "tail"; // pair occupies units 254..255
        var name = Run(new DocumentFacts { Title = title })!.DisplayName;
        Assert.Equal(254, name.Length);
        Assert.All(name, c => Assert.False(char.IsSurrogate(c)));

        var exact = new string('b', 255) + "zz";
        Assert.Equal(255, Run(new DocumentFacts { Title = exact })!.DisplayName.Length);
    }

    [Fact]
    public void Unique_id_that_exactly_fills_512_is_standalone()
    {
        var id = new string('u', 512 - "standalone:".Length);
        var r = Run(new DocumentFacts { ProjectInformationUniqueId = id, PathName = "p" })!;
        Assert.Equal("STANDALONE", r.IdentityKind.ToWire());
        Assert.Equal(512, r.DocumentKey.Length);
    }

    [Fact]
    public void Unique_id_too_long_for_512_falls_to_session_only()
    {
        var id = new string('u', 512 - "standalone:".Length + 1);
        var r = Run(new DocumentFacts { ProjectInformationUniqueId = id, PathName = "p" })!;
        Assert.Equal("SESSION_ONLY", r.IdentityKind.ToWire());
        Assert.True(r.DocumentKey.Length <= 512);
    }
}
