using System.Security.Principal;
using Autodesk.Revit.UI;
using NanoBIM.RevitAddin.Core;

namespace NanoBIM.RevitAddin;

/// <summary>Thin Revit shell: gathers plain values, starts the Core link in the background. No Revit type enters Core.</summary>
public sealed class App : IExternalApplication
{
    private static readonly TimeSpan ShutdownWait = TimeSpan.FromSeconds(2);

    private CancellationTokenSource? _cts;
    private Task? _run;
    private IAdapterLog? _log;

    public Result OnStartup(UIControlledApplication application)
    {
        try
        {
            _log = new FileAdapterLog(FileAdapterLog.DefaultPath());
            try
            {
                var identity = AdapterIdentity.Create(
                    application.ControlledApplication.VersionNumber,
                    application.ControlledApplication.VersionBuild,
                    Environment.ProcessId,
                    Guid.NewGuid(),
                    AdapterBuildHash.ForAssembly(typeof(App).Assembly));
                var link = new AdapterLink(
                    identity,
                    () => WindowsIdentity.GetCurrent().User!.Value,
                    new NamedPipeConnector(),
                    TimeProvider.System,
                    _log);
                var cts = new CancellationTokenSource();
                _cts = cts;
                _run = Task.Run(() => link.RunAsync(cts.Token));
            }
            catch (Exception ex)
            {
                // Stay loaded but idle (decision on #409).
                _log.Write("error", "startup.failed", ex.GetType().Name);
            }
        }
        catch (Exception)
        {
            // Even logging failed: nothing more can be done, and Revit must not see an exception.
        }

        return Result.Succeeded;
    }

    public Result OnShutdown(UIControlledApplication application)
    {
        try
        {
            _cts?.Cancel();
            _run?.Wait(ShutdownWait);
        }
        catch (Exception)
        {
            // Never throw into Revit; cancellation surfaces as AggregateException here.
        }

        return Result.Succeeded;
    }
}
