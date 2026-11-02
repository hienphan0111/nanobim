using System.IO.Pipes;

namespace NanoBIM.RevitAddin.Core;

public interface IPipeConnector
{
    Task<Stream> ConnectAsync(string pipeShortName, CancellationToken ct);
}

/// <summary>Connects to a local named pipe with a 5 s connect timeout.</summary>
public sealed class NamedPipeConnector : IPipeConnector
{
    public const int ConnectTimeoutMs = 5000;

    public async Task<Stream> ConnectAsync(string pipeShortName, CancellationToken ct)
    {
        var client = new NamedPipeClientStream(".", pipeShortName, PipeDirection.InOut, PipeOptions.Asynchronous);
        try
        {
            await client.ConnectAsync(ConnectTimeoutMs, ct).ConfigureAwait(false);
            return client;
        }
        catch
        {
#if NET
            await client.DisposeAsync().ConfigureAwait(false);
#else
            client.Dispose();
#endif
            throw;
        }
    }
}
