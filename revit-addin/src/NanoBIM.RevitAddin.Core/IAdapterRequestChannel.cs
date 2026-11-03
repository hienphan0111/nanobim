using System.Text.Json.Nodes;

namespace NanoBIM.RevitAddin.Core;

/// <summary>What a feature needs from the adapter link: a hello hook and requests on the current session.</summary>
public interface IAdapterRequestChannel
{
    event Action? HelloOk;

    Task<JsonObject> SendRequestAsync(string method, JsonObject payload, CancellationToken ct = default);
}
