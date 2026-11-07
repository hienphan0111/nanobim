using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Security.Principal;
using Autodesk.Revit.UI;
using NanoBIM.RevitAddin.Core;
using NanoBIM.RevitAddin.Core.Documents;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin;

/// <summary>Thin Revit shell: gathers plain values, starts the Core link in the background. No Revit type enters Core.</summary>
public sealed class App : IExternalApplication
{
    private static readonly TimeSpan ShutdownWait = TimeSpan.FromSeconds(2);

    private CancellationTokenSource? _cts;
    private Task? _run;
    private IDisposable? _events; // DocumentEvents; typed as IDisposable so App has no Core-typed field

    public Result OnStartup(UIControlledApplication application)
    {
        try
        {
            Start(application);
        }
        catch (Exception)
        {
            // Core missing or even logging failed: nothing more can be done, and Revit must not see an exception.
        }

        return Result.Succeeded;
    }

    // NoInlining: Core types are resolved when this method is JIT-compiled, so a missing or unloadable
    // NanoBIM.RevitAddin.Core.dll throws at the call above, inside OnStartup's try, not into Revit.
    // For the same reason App has no Core-typed field.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private void Start(UIControlledApplication application)
    {
        var log = new FileAdapterLog(FileAdapterLog.DefaultPath());
        try
        {
            var sessionId = Guid.NewGuid();
            var identity = AdapterIdentity.Create(
                application.ControlledApplication.VersionNumber,
                application.ControlledApplication.VersionBuild,
#if NET
                Environment.ProcessId,
#else
                Process.GetCurrentProcess().Id,
#endif
                sessionId,
                AdapterBuildHash.ForAssembly(typeof(App).Assembly));
            var link = new AdapterLink(
                identity,
                () => WindowsIdentity.GetCurrent().User!.Value,
                new NamedPipeConnector(),
                TimeProvider.System,
                log);
            var tracker = new DocumentTracker(link, sessionId, TimeProvider.System, log);
            var events = new DocumentEvents(application, tracker, log);
            _events = events;
            var dispatcher = new ExternalEventDispatcher();
            WorkPoller? poller = null;
            var reader = new RevitSnapshotReader(events.FindDocument);
            var queue = new RevitWorkQueue(
                dispatcher,
                link,
                reader,
                tracker,
                TimeProvider.System,
                log,
                (workId, generation) => poller?.JobFinished(workId, generation),
                link,
                new RevitViewCapturer(reader, events.FindDocument),
                tracker,
                new RevitViewFocuser(reader, events.FindDocument, log),
                new RevitFocusDocuments(tracker, reader, events.FindDocumentByHandle));
            poller = new WorkPoller(link, link, queue, log);
            var handler = new SnapshotEventHandler(queue, reader);
            dispatcher.Attach(ExternalEvent.Create(handler));
            var cts = new CancellationTokenSource();
            _cts = cts;
            _run = Task.Run(() => link.RunAsync(cts.Token));
        }
        catch (Exception ex)
        {
            // Stay loaded but idle (decision on #409).
            log.Write("error", "startup.failed", ex.GetType().Name);
        }
    }

    public Result OnShutdown(UIControlledApplication application)
    {
        try
        {
            _events?.Dispose(); // unsubscribes every event before the link is cancelled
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
