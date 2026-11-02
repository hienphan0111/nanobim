#if !NET
using System.ComponentModel;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace System.Runtime.CompilerServices
{
    [EditorBrowsable(EditorBrowsableState.Never)]
    internal static class IsExternalInit
    {
    }
}

namespace NanoBIM.RevitAddin.Core
{
    /// <summary>net48-only helpers for APIs the .NET Framework lacks. Output matches the net8.0 path byte-for-byte.</summary>
    internal static class Net48Compat
    {
        public static string ToLowerHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes)
            {
                sb.Append(b.ToString("x2", System.Globalization.CultureInfo.InvariantCulture));
            }
            return sb.ToString();
        }

        public static string Sha256Hex(Stream stream)
        {
            using var sha = SHA256.Create();
            return ToLowerHex(sha.ComputeHash(stream));
        }

        public static void MoveOverwrite(string from, string to)
        {
            if (File.Exists(to))
            {
                File.Delete(to);
            }
            File.Move(from, to);
        }

        public static double Clamp(double value, double min, double max) => value < min ? min : value > max ? max : value;

        public static Task Delay(TimeProvider time, TimeSpan delay, System.Threading.CancellationToken ct) =>
            TimeProviderTaskExtensions.Delay(time, delay, ct);

        public static System.Threading.CancellationTokenSource TimeoutSource(TimeSpan timeout, TimeProvider time) =>
            time.CreateCancellationTokenSource(timeout);

        public static byte[] RandomBytes(int count)
        {
            var bytes = new byte[count];
            using var rng = RandomNumberGenerator.Create();
            rng.GetBytes(bytes);
            return bytes;
        }
    }
}
#endif
