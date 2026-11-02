using System.Runtime.ExceptionServices;

namespace NanoBIM.Agent.Hosting;

/// <summary>
/// Runs the desktop pipe server and the add-in pipe server under one cancellation. If either ends with a
/// failure (e.g. <c>PipeNameInUseException</c>) the other is cancelled and the first failure is rethrown,
/// so the agent never runs half-wired and the exit behaviour matches a single-pipe failure.
/// </summary>
public static class DualPipeRunner
{
    /// <param name="addinListening">Completes once the add-in server's first instance exists (its <c>onFirstInstance</c>).</param>
    public static async Task RunAsync(
        string desktopName,
        string addinName,
        Func<string, CancellationToken, Task> desktop,
        Func<string, CancellationToken, Task> addin,
        Task addinListening,
        CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var addinTask = Task.Run(() => addin(addinName, linked.Token));

        // The desktop server, and with it the ready line, starts only once the add-in pipe exists, so a taken
        // add-in name ends the run exactly like a taken desktop name: exit code 3 and nothing on stdout.
        await Task.WhenAny(addinListening, addinTask).ConfigureAwait(false);
        if (addinTask.IsCompleted)
        {
            await addinTask.ConfigureAwait(false);
            return;
        }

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
            if (failed is not null) ExceptionDispatchInfo.Throw(failed.Exception!.GetBaseException());
            if (!ct.IsCancellationRequested) throw;
        }
    }
}
