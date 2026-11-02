namespace NanoBIM.Agent.Hosting;

/// <summary>
/// Runs the desktop pipe server and the add-in pipe server under one cancellation. If either ends with a
/// failure (e.g. <c>PipeNameInUseException</c>) the other is cancelled and the first failure is rethrown,
/// so the agent never runs half-wired and the exit behaviour matches a single-pipe failure.
/// </summary>
public static class DualPipeRunner
{
    public static async Task RunAsync(
        string desktopName,
        string addinName,
        Func<string, CancellationToken, Task> desktop,
        Func<string, CancellationToken, Task> addin,
        CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        // The add-in server starts first so a taken add-in name is found before the desktop ready line is signalled.
        var addinTask = Task.Run(() => addin(addinName, linked.Token));
        var desktopTask = Task.Run(() => desktop(desktopName, linked.Token));
        var tasks = new[] { addinTask, desktopTask };

        var first = await Task.WhenAny(tasks).ConfigureAwait(false);
        // Any end of one server (failure, or an unexpected return) stops the other.
        await linked.CancelAsync().ConfigureAwait(false);
        try { await Task.WhenAll(tasks).ConfigureAwait(false); }
        catch
        {
            // Prefer the failure of the server that ended first; ignore cancellation fallout from the other.
            var failed = first.IsFaulted ? first : tasks.FirstOrDefault(t => t.IsFaulted);
            if (failed is not null) throw failed.Exception!.GetBaseException();
            if (!ct.IsCancellationRequested) throw;
        }
    }
}
