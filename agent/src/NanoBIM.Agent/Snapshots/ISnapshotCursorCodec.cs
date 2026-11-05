using System.Security.Cryptography;
using System.Text;

namespace NanoBIM.Agent.Snapshots;

/// <summary>Encodes and verifies page cursors: <c>v1.&lt;base64url(offset+snapshotId)&gt;.&lt;hmac&gt;</c>.</summary>
public interface ISnapshotCursorCodec
{
    string Encode(long offset, Guid snapshotId);

    /// <summary>False for a malformed or forged cursor.</summary>
    bool TryDecode(string cursor, out long offset, out Guid snapshotId);
}

/// <summary>HMAC-SHA256 cursor codec with a per-process random key.</summary>
public sealed class HmacSnapshotCursorCodec : ISnapshotCursorCodec
{
    private const string Prefix = "v1.";
    private readonly byte[] _key;

    public HmacSnapshotCursorCodec() : this(RandomNumberGenerator.GetBytes(32)) { }

    public HmacSnapshotCursorCodec(byte[] key) => _key = (byte[])key.Clone();

    public string Encode(long offset, Guid snapshotId)
    {
        var body = Base64Url(Encoding.ASCII.GetBytes($"{offset.ToString(System.Globalization.CultureInfo.InvariantCulture)}:{snapshotId:D}"));
        return $"{Prefix}{body}.{Base64Url(Mac(body))}";
    }

    public bool TryDecode(string cursor, out long offset, out Guid snapshotId)
    {
        offset = 0; snapshotId = default;
        if (cursor is null || !cursor.StartsWith(Prefix, StringComparison.Ordinal)) return false;
        var parts = cursor[Prefix.Length..].Split('.');
        if (parts.Length != 2) return false;
        try
        {
            var given = FromBase64Url(parts[1]);
            if (!CryptographicOperations.FixedTimeEquals(given, Mac(parts[0]))) return false;
            var text = Encoding.ASCII.GetString(FromBase64Url(parts[0]));
            var sep = text.IndexOf(':');
            if (sep <= 0) return false;
            return long.TryParse(text.AsSpan(0, sep), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out offset)
                && Guid.TryParseExact(text[(sep + 1)..], "D", out snapshotId);
        }
        catch (FormatException) { return false; }
    }

    private byte[] Mac(string body) => HMACSHA256.HashData(_key, Encoding.ASCII.GetBytes(Prefix + body));

    private static string Base64Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static byte[] FromBase64Url(string s)
    {
        // Convert.FromBase64String also accepts whitespace and the non-URL alphabet.
        // The cursor wire format uses only unpadded base64url.
        if (s.Any(c => !(c is >= 'A' and <= 'Z' or >= 'a' and <= 'z' or >= '0' and <= '9' or '-' or '_')))
            throw new FormatException();
        var t = s.Replace('-', '+').Replace('_', '/');
        t = t.PadRight(t.Length + (4 - t.Length % 4) % 4, '=');
        return Convert.FromBase64String(t);
    }
}
