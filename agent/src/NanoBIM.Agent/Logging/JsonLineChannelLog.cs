using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Logging;

public sealed class JsonLineChannelLog : IChannelLog
{
    private readonly TextWriter _writer;
    private readonly object _gate = new();

    public JsonLineChannelLog(TextWriter writer)
    {
        _writer = writer ?? throw new ArgumentNullException(nameof(writer));
    }

    public void ConnectionAccepted(string connectionId) => Emit("connection.accepted", connectionId);

    public void HelloOk(string connectionId) => Emit("hello.ok", connectionId);

    public void HelloRejected(string connectionId, string code) =>
        Emit("hello.rejected", connectionId, ("code", code));

    public void RequestError(string connectionId, string? method, string code) =>
        Emit("request.error", connectionId, ("method", method), ("code", code));

    public void RequestCancelFailed(string connectionId, string? method) =>
        Emit("request.cancel_failed", connectionId, ("method", method));

    public void ConnectionClosed(string connectionId, string reason) =>
        Emit("connection.closed", connectionId, ("reason", reason));

    public void PipeInstanceFailed(string reason) => Emit("pipe.instance_failed", "server", ("reason", reason));

    public void PipeInstanceResetFailed(string reason) => Emit("pipe.instance_reset_failed", "server", ("reason", reason));

    public void CaptureIntegrityFailed(Guid viewpointId, string storedHashPrefix, string actualHashPrefix) =>
        Emit("capture.integrity_error", "agent", ("viewpointId", viewpointId.ToString("D")), ("storedSha256Prefix", storedHashPrefix), ("actualSha256Prefix", actualHashPrefix));

    private void Emit(string evt, string connectionId, params (string Key, string? Value)[] fields)
    {
        var line = new JsonObject
        {
            ["ts"] = DateTime.UtcNow.ToString("O", System.Globalization.CultureInfo.InvariantCulture),
            ["event"] = evt,
            ["connectionId"] = connectionId,
        };
        foreach (var (key, value) in fields)
        {
            if (value is not null) line[key] = value;
        }
        lock (_gate)
        {
            _writer.WriteLine(line.ToJsonString());
            _writer.Flush();
        }
    }
}
