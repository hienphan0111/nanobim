namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Asks Revit to call RunSlice on its own thread (ExternalEvent.Raise in the shell). Must not throw for a pending raise.</summary>
public interface IRevitDispatcher
{
    void Raise();
}
