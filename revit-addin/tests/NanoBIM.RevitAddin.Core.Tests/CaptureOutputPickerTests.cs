using NanoBIM.RevitAddin.Core.Work;
using Xunit;

namespace NanoBIM.RevitAddin.Core.Tests;

public sealed class CaptureOutputPickerTests : IDisposable
{
    private const long Max = 8L * 1024 * 1024;
    private readonly string _dir = Directory.CreateTempSubdirectory("pick").FullName;

    public void Dispose() => Directory.Delete(_dir, true);

    private string Write(string name, int size = 10)
    {
        var p = Path.Combine(_dir, name);
        File.WriteAllBytes(p, new byte[size]);
        return p;
    }

    private static byte[] Png(int w, int h)
    {
        var b = new byte[33];
        new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, (byte)'I', (byte)'H', (byte)'D', (byte)'R' }.CopyTo(b, 0);
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(b.AsSpan(16), w);
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(b.AsSpan(20), h);
        return b;
    }

    [Fact]
    public void One_png_returns_its_name()
    {
        Write("capture.png");
        var r = CaptureOutputPicker.Pick(_dir, Max);
        Assert.False(r.IsFailure);
        Assert.Equal("capture.png", r.FileName);
    }

    [Fact]
    public void Zero_files_is_export_failed()
        => Assert.Equal("EXPORT_FAILED", CaptureOutputPicker.Pick(_dir, Max).FailureCode);

    [Fact]
    public void Two_pngs_is_export_failed()
    {
        Write("a.png");
        Write("b.png");
        Assert.Equal("EXPORT_FAILED", CaptureOutputPicker.Pick(_dir, Max).FailureCode);
    }

    [Fact]
    public void Oversized_png_is_too_large_and_deleted()
    {
        var p = Write("capture.png", (int)Max + 1);
        Assert.Equal("TOO_LARGE", CaptureOutputPicker.Pick(_dir, Max).FailureCode);
        Assert.False(File.Exists(p));
    }

    [Fact]
    public void Png_of_exactly_max_bytes_is_accepted()
    {
        var p = Write("capture.png", (int)Max);
        Assert.Equal("capture.png", CaptureOutputPicker.Pick(_dir, Max).FileName);
        Assert.True(File.Exists(p));
    }

    [Fact]
    public void Missing_directory_is_export_failed()
        => Assert.Equal("EXPORT_FAILED", CaptureOutputPicker.Pick(Path.Combine(_dir, "missing"), Max).FailureCode);

    [Fact]
    public void Stray_txt_is_deleted_even_without_a_png()
    {
        var txt = Write("note.txt");
        Assert.Equal("EXPORT_FAILED", CaptureOutputPicker.Pick(_dir, Max).FailureCode);
        Assert.False(File.Exists(txt));
    }

    [Fact]
    public void Stray_txt_is_deleted()
    {
        var txt = Write("note.txt");
        Write("capture.png");
        var r = CaptureOutputPicker.Pick(_dir, Max);
        Assert.Equal("capture.png", r.FileName);
        Assert.False(File.Exists(txt));
    }

    [Fact]
    public void Header_reader_returns_size()
    {
        var p = Path.Combine(_dir, "x.png");
        File.WriteAllBytes(p, Png(2048, 1152));
        Assert.True(PngHeader.TryReadSize(p, out var w, out var h));
        Assert.Equal((2048, 1152), (w, h));
    }

    [Fact]
    public void Header_reader_rejects_missing_signature()
    {
        var p = Path.Combine(_dir, "x.png");
        var b = Png(2048, 10);
        b[1] = 0;
        File.WriteAllBytes(p, b);
        Assert.False(PngHeader.TryReadSize(p, out _, out _));
    }

    [Fact]
    public void Header_reader_rejects_a_truncated_header()
    {
        var p = Path.Combine(_dir, "x.png");
        File.WriteAllBytes(p, Png(2048, 10).AsSpan(0, 20).ToArray());
        Assert.False(PngHeader.TryReadSize(p, out _, out _));
    }

    [Fact]
    public void Header_reader_rejects_a_first_chunk_other_than_ihdr()
    {
        var p = Path.Combine(_dir, "x.png");
        var b = Png(2048, 10);
        b[12] = (byte)'X';
        File.WriteAllBytes(p, b);
        Assert.False(PngHeader.TryReadSize(p, out _, out _));
    }

    [Fact]
    public void Header_reader_rejects_zero_height()
    {
        var p = Path.Combine(_dir, "x.png");
        File.WriteAllBytes(p, Png(2048, 0));
        Assert.False(PngHeader.TryReadSize(p, out _, out _));
    }

    [Fact]
    public void Camera_converts_eye_only()
    {
        var fwd = new CaptureVector(0, 1, 0);
        var up = new CaptureVector(0, 0, 1);
        var cam = CaptureCameraConverter.ToMetres(new CaptureVector(3.28084, 0, 0), fwd, up, f => f * 0.3048);
        Assert.Equal(1.0, cam.Eye.X, 4);
        Assert.Equal(fwd, cam.Forward);
        Assert.Equal(up, cam.Up);
    }
}
