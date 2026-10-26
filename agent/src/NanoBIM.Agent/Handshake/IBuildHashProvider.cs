using System.Security.Cryptography;

namespace NanoBIM.Agent.Handshake;

public interface IBuildHashProvider
{
    /// <summary>Lowercase hex SHA-256 of the running agent binary.</summary>
    string BuildHash { get; }
}

public sealed class BuildHashUnavailableException : Exception
{
    public BuildHashUnavailableException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>SHA-256 of the file at <see cref="Environment.ProcessPath"/>, streamed once and cached.</summary>
public sealed class ProcessPathBuildHashProvider : IBuildHashProvider
{
    private readonly Lazy<string> _hash;

    public ProcessPathBuildHashProvider() : this(Environment.ProcessPath) { }

    public ProcessPathBuildHashProvider(string? path)
    {
        _hash = new Lazy<string>(() => Compute(path), LazyThreadSafetyMode.ExecutionAndPublication);
    }

    public string BuildHash => _hash.Value;

    /// <summary>Computes eagerly so the host can refuse to start.</summary>
    public string Resolve() => _hash.Value;

    private static string Compute(string? path)
    {
        if (string.IsNullOrEmpty(path)) throw new BuildHashUnavailableException("process path is unavailable");
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new BuildHashUnavailableException("process binary is unreadable", ex);
        }
    }
}
