using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class AdapterCoreTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("addin-core-").FullName;
    private const string Hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    public void Dispose() => Directory.Delete(_dir, true);

    [Fact]
    public void Hash_of_known_bytes()
    {
        var p = Path.Combine(_dir, "a.bin");
        File.WriteAllBytes(p, new byte[] { 1, 2, 3 });
        Assert.Equal(Convert.ToHexString(SHA256.HashData(new byte[] { 1, 2, 3 })).ToLowerInvariant(), AdapterBuildHash.Compute(p));
        Assert.Equal("039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81", AdapterBuildHash.Compute(p));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public void Empty_path_throws(string p) =>
        Assert.Throws<AdapterBuildHashUnavailableException>(() => AdapterBuildHash.Compute(p));

    [Fact]
    public void Missing_file_throws() =>
        Assert.Throws<AdapterBuildHashUnavailableException>(() => AdapterBuildHash.Compute(Path.Combine(_dir, "nope")));

    [Fact]
    public void ForAssembly_is_cached()
    {
        var asm = typeof(AdapterBuildHash).Assembly;
        Assert.Same(AdapterBuildHash.ForAssembly(asm), AdapterBuildHash.ForAssembly(asm));
    }

    [Fact]
    public void Create_succeeds()
    {
        var g = Guid.NewGuid();
        var id = AdapterIdentity.Create("2025", "25.0.2.419", 1234, g, Hash);
        Assert.Equal(new AdapterIdentity(Hash, "2.1", 2025, "25.0.2.419", 1234, g), id);
    }

    [Theory]
    [InlineData("abc", "b", 1, Hash)]
    [InlineData("2019", "b", 1, Hash)]
    [InlineData(" 2025", "b", 1, Hash)]
    [InlineData("2025", "", 1, Hash)]
    [InlineData("2025", "b", 0, Hash)]
    [InlineData("2025", "b", 1, "0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef")]
    [InlineData("2025", "b", 1, Hash + "\n")]
    public void Create_rejects(string v, string b, int pid, string h) =>
        Assert.Throws<ArgumentException>(() => AdapterIdentity.Create(v, b, pid, Guid.NewGuid(), h));

    [Fact]
    public void Log_rotates_and_stays_under_cap()
    {
        var p = Path.Combine(_dir, "sub", "l.log");
        var log = new FileAdapterLog(p, 300);
        for (var i = 0; i < 20; i++) log.Write("info", "evt" + i, "d");
        Assert.True(File.Exists(p));
        Assert.True(File.Exists(p + ".1"));
        Assert.True(new FileInfo(p).Length <= 300);
        Assert.True(new FileInfo(p + ".1").Length <= 300);
        foreach (var line in File.ReadAllLines(p).Concat(File.ReadAllLines(p + ".1")))
        {
            using var doc = JsonDocument.Parse(line);
            Assert.True(doc.RootElement.TryGetProperty("ts", out _));
        }
    }

    [Fact]
    public void Log_default_path_is_under_local_app_data()
    {
        var expected = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MachBIM", "logs", "revit-addin.log");
        Assert.Equal(expected, FileAdapterLog.DefaultPath());
    }

    [Fact]
    public void Log_never_throws()
    {
        new FileAdapterLog(Path.Combine(_dir, "bad\0name", "x.log")).Write("info", "e");
        new FileAdapterLog(_dir).Write("info", "e"); // path is a directory
    }

    [Fact]
    public void Log_concurrent_writes_have_no_torn_lines()
    {
        var p = Path.Combine(_dir, "c.log");
        var log = new FileAdapterLog(p);
        Parallel.For(0, 8, new ParallelOptions { MaxDegreeOfParallelism = 8 }, t =>
        {
            for (var i = 0; i < 100; i++) log.Write("info", "t" + t, new string('x', 50));
        });
        var lines = File.ReadAllLines(p);
        Assert.Equal(800, lines.Length);
        foreach (var l in lines) JsonDocument.Parse(l).Dispose();
    }
}
