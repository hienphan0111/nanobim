using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace NanoBIM.Agent.Identity;

public static partial class PipeNames
{
    private const string Prefix = "mach-bim-agent-";
    private const string AddinPrefix = "mach-bim-addin-";

#if NET
    // [GeneratedRegex] with `$` would accept a trailing "\n"; \z does not.
    [GeneratedRegex(@"^S-1-[0-9-]+\z")]
    private static partial Regex SidPattern();
#else
    // net48 (Revit add-in lane): no source generator; identical pattern.
    private static readonly Regex SidRegex = new(@"^S-1-[0-9-]+\z");

    private static Regex SidPattern() => SidRegex;

    private static string ToLowerHex(byte[] bytes)
    {
        var sb = new StringBuilder(bytes.Length * 2);
        foreach (var b in bytes)
        {
            sb.Append(b.ToString("x2", System.Globalization.CultureInfo.InvariantCulture));
        }
        return sb.ToString();
    }
#endif

    public static string SidHash(string sid)
    {
        if (sid is null || !SidPattern().IsMatch(sid))
        {
            throw new ArgumentException("sid must be a Windows SID (S-1-...)", nameof(sid));
        }
#if NET
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(sid));
        return Convert.ToHexString(digest).ToLowerInvariant()[..32];
#else
        byte[] digest;
        using (var sha = SHA256.Create())
        {
            digest = sha.ComputeHash(Encoding.UTF8.GetBytes(sid));
        }
        return ToLowerHex(digest).Substring(0, 32);
#endif
    }

    public static string PipeShortName(string sid) => Prefix + SidHash(sid);

    public static string PipePath(string sid) => @"\\.\pipe\" + PipeShortName(sid);

    public static string AddinPipeShortName(string sid) => AddinPrefix + SidHash(sid);

    public static string AddinPipePath(string sid) => @"\\.\pipe\" + AddinPipeShortName(sid);

    public static string MutexName(string sid) => @"Local\" + PipeShortName(sid);
}
