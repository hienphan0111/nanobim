using System.Text.Json;

namespace NanoBIM.Agent.Hosting;

/// <summary>
/// Announces the pipe path to the parent: exactly one <c>{"event":"listening","pipe":"..."}</c> line on stdout per process.
/// </summary>
public sealed class ReadySignal(TextWriter stdout, TextWriter stderr, string pipePath)
{
    private int _signalled;

    /// <returns>false when the line could not be written (stdout closed); the caller shuts down.</returns>
    public bool Signal()
    {
        if (Interlocked.Exchange(ref _signalled, 1) != 0) return true;
        try
        {
            stdout.Write(JsonSerializer.Serialize(new Ready("listening", pipePath)) + "\n");
            stdout.Flush();
            return true;
        }
        catch (Exception)
        {
            try { stderr.WriteLine("mach-bim-agent: {\"event\":\"ready_line_failed\"}"); } catch (Exception) { }
            return false;
        }
    }

    private sealed record Ready(
        [property: System.Text.Json.Serialization.JsonPropertyName("event")] string Event,
        [property: System.Text.Json.Serialization.JsonPropertyName("pipe")] string Pipe);
}
