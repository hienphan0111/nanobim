namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Result of picking the exported file: the bare file name, or a failure code.</summary>
public readonly record struct PickResult(string? FileName, string? FailureCode)
{
    public bool IsFailure => FailureCode is not null;
}

/// <summary>Picks the single exported PNG from the output directory and deletes strays. Pure file logic, no Revit.</summary>
public static class CaptureOutputPicker
{
    public static PickResult Pick(string outputDirectory, long maxBytes)
    {
        List<string> files;
        try
        {
            files = Directory.EnumerateFiles(outputDirectory).ToList();
        }
        catch (Exception)
        {
            return new PickResult(null, "EXPORT_FAILED");
        }

        var pngs = new List<string>();
        foreach (var path in files)
        {
            if (string.Equals(Path.GetExtension(path), ".png", StringComparison.OrdinalIgnoreCase))
            {
                pngs.Add(path);
                continue;
            }
            TryDelete(path);
        }

        if (pngs.Count != 1) return new PickResult(null, "EXPORT_FAILED");
        var png = pngs[0];
        long length;
        try
        {
            length = new FileInfo(png).Length;
        }
        catch (Exception)
        {
            return new PickResult(null, "EXPORT_FAILED");
        }
        if (length > maxBytes)
        {
            TryDelete(png);
            return new PickResult(null, "TOO_LARGE");
        }
        return new PickResult(Path.GetFileName(png), null);
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (Exception) { /* best effort; the job cleans up on failure */ }
    }
}

/// <summary>Reads the pixel size from a PNG IHDR header, so the size describes the bytes that were sent.</summary>
public static class PngHeader
{
    private static readonly byte[] Signature = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };

    public static bool TryReadSize(string path, out int width, out int height)
    {
        width = 0;
        height = 0;
        try
        {
            var buf = new byte[24];
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            var read = 0;
            while (read < buf.Length)
            {
                var n = fs.Read(buf, read, buf.Length - read);
                if (n <= 0) return false;
                read += n;
            }
            for (var i = 0; i < Signature.Length; i++)
            {
                if (buf[i] != Signature[i]) return false;
            }
            if (buf[12] != (byte)'I' || buf[13] != (byte)'H' || buf[14] != (byte)'D' || buf[15] != (byte)'R') return false;
            var w = ReadBigEndian(buf, 16);
            var h = ReadBigEndian(buf, 20);
            if (w < 1 || h < 1) return false;
            width = w;
            height = h;
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static int ReadBigEndian(byte[] b, int o)
    {
        var v = ((uint)b[o] << 24) | ((uint)b[o + 1] << 16) | ((uint)b[o + 2] << 8) | b[o + 3];
        return v > int.MaxValue ? 0 : (int)v;
    }
}

/// <summary>Camera conversion from Revit internal feet to metres; the converter is injected so no UnitUtils is needed.</summary>
public static class CaptureCameraConverter
{
    public static CaptureCamera ToMetres(
        CaptureVector eyeFeet,
        CaptureVector forward,
        CaptureVector up,
        Func<double, double> feetToMetres)
        => new(
            new CaptureVector(feetToMetres(eyeFeet.X), feetToMetres(eyeFeet.Y), feetToMetres(eyeFeet.Z)),
            forward,
            up);
}
