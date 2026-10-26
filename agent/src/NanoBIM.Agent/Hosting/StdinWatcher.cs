namespace NanoBIM.Agent.Hosting;

/// <summary>EOF on stdin means the parent is gone. Everything read before EOF is discarded.</summary>
public static class StdinWatcher
{
    public static Task WatchAsync(Stream stdin, Action onEof) => Task.Run(async () =>
    {
        var buffer = new byte[256];
        try
        {
            while (await stdin.ReadAsync(buffer).ConfigureAwait(false) > 0) { }
        }
        catch (Exception) { }
        onEof();
    });
}
