using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class BuildHashProviderTests
{
    [Fact]
    public void Hash_of_temp_file_equals_known_sha256()
    {
        var path = Path.GetTempFileName();
        try
        {
            File.WriteAllText(path, "abc");
            Assert.Equal("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", new ProcessPathBuildHashProvider(path).BuildHash);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Hash_is_cached()
    {
        var path = Path.GetTempFileName();
        File.WriteAllText(path, "abc");
        var provider = new ProcessPathBuildHashProvider(path);
        var first = provider.BuildHash;
        File.Delete(path);
        Assert.Equal(first, provider.BuildHash);
    }

    [Fact]
    public void Null_or_missing_path_throws()
    {
        Assert.Throws<BuildHashUnavailableException>(() => new ProcessPathBuildHashProvider((string?)null).BuildHash);
        Assert.Throws<BuildHashUnavailableException>(() => new ProcessPathBuildHashProvider(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"))).BuildHash);
    }
}
