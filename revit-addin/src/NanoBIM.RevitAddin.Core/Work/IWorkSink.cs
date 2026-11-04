namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Receives work on the network thread. Must only enqueue; never touch the Revit Document here.</summary>
public interface IWorkSink
{
    void Accept(WorkItem work);
}
