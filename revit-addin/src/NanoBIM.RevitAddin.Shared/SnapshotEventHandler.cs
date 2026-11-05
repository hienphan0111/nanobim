using Autodesk.Revit.UI;
using NanoBIM.RevitAddin.Core.Work;

namespace NanoBIM.RevitAddin;

/// <summary>Runs one RevitWorkQueue slice on Revit's thread when the ExternalEvent fires. Never throws into Revit.</summary>
internal sealed class SnapshotEventHandler : IExternalEventHandler
{
    private readonly RevitWorkQueue _queue;
    private readonly RevitSnapshotReader _reader;

    public SnapshotEventHandler(RevitWorkQueue queue, RevitSnapshotReader reader)
    {
        _queue = queue;
        _reader = reader;
    }

    public void Execute(UIApplication app)
    {
        try
        {
            _reader.Enter(app);
            try
            {
                _queue.RunSlice(RevitWorkQueue.DefaultBudget);
            }
            finally
            {
                _reader.Leave();
            }
        }
        catch (Exception)
        {
            // RunSlice never throws; this is the last line of defence for Revit's thread.
        }
    }

    public string GetName() => "NanoBIM snapshot";
}

/// <summary>IRevitDispatcher over an ExternalEvent that is created after the queue (the event needs the handler).</summary>
internal sealed class ExternalEventDispatcher : IRevitDispatcher
{
    private ExternalEvent? _event;

    public void Attach(ExternalEvent externalEvent) => _event = externalEvent;

    public void Raise() => _event?.Raise();
}
