namespace NanoBIM.RevitAddin.Core;

/// <summary>Event log for the add-in. Callers pass event names and exception type names only, never secrets or nonces.</summary>
public interface IAdapterLog
{
    void Write(string level, string eventName, string? detail = null);
}
