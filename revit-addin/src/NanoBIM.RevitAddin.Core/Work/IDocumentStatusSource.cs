namespace NanoBIM.RevitAddin.Core.Work;

/// <summary>Epoch and active flag of a tracked document.</summary>
public sealed record DocumentStatus(long Epoch, bool Active);

/// <summary>Read side of the document tracker. Returns null when no document with that key is open. Never blocks on the network.</summary>
public interface IDocumentStatusSource
{
    DocumentStatus? GetStatus(string documentKey);
}
