namespace NanoBIM.RevitAddin.Core.Work;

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
