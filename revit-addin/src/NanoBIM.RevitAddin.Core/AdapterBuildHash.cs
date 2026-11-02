using System.Collections.Concurrent;
using System.Reflection;
using System.Security.Cryptography;

namespace NanoBIM.RevitAddin.Core;

public sealed class AdapterBuildHashUnavailableException : Exception
{
    public AdapterBuildHashUnavailableException(string message) : base(message) { }
    public AdapterBuildHashUnavailableException(string message, Exception inner) : base(message, inner) { }
}

public static class AdapterBuildHash
{
    private static readonly ConcurrentDictionary<Assembly, Lazy<string>> Cache = new();

    public static string Compute(string assemblyPath)
    {
        if (string.IsNullOrWhiteSpace(assemblyPath))
        {
            throw new AdapterBuildHashUnavailableException("Assembly path is empty.");
        }
        try
        {
            using var stream = new FileStream(assemblyPath, FileMode.Open, FileAccess.Read, FileShare.Read);
#if NET
            return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
#else
            return Net48Compat.Sha256Hex(stream);
#endif
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            throw new AdapterBuildHashUnavailableException("Assembly file is missing or unreadable.", ex);
        }
    }

    public static string ForAssembly(Assembly assembly)
    {
#if NET
        ArgumentNullException.ThrowIfNull(assembly);
#else
        if (assembly is null) throw new ArgumentNullException(nameof(assembly));
#endif
        // Lazy with default mode caches exceptions; use PublicationOnly so failures can be retried.
        return Cache.GetOrAdd(assembly, a => new Lazy<string>(() => Compute(a.Location), LazyThreadSafetyMode.PublicationOnly)).Value;
    }
}
