using System.Security.Cryptography;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Captures;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;
using NanoBIM.Agent.Logging;

namespace NanoBIM.Agent.Methods;

/// <summary>
/// agent.readViewpointImage (pipe-only, contracts agent-viewpoint-image-read / -chunk): serves a stored capture in chunks and
/// never serves bytes that no longer match the hash it reported. Never logs payload values or bytes.
/// </summary>
public static class ViewpointImageMethods
{
    public const string Name = "agent.readViewpointImage";
    public const int ChunkBytes = 524288;

    public static void Register(MethodRegistry registry, DeviceCredentialStore credentials, LocalHandshakeStore handshakes, CaptureStore captures, IChannelLog? log = null) =>
        registry.Register(Name, (payload, ct) =>
        {
            var o = SnapshotMethods.Obj(payload, "projectId", "viewpointId", "offset");
            var projectId = SnapshotMethods.Id(SnapshotMethods.Str(o["projectId"]));
            var viewpointId = SnapshotMethods.Id(SnapshotMethods.Str(o["viewpointId"]));
            var offset = ParseOffset(o["offset"]);

            if (!handshakes.TryGet(projectId, out _)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out _)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");

            var stored = captures.TryGet(viewpointId);
            if (stored is null || stored.ProjectId != projectId) throw new ChannelErrorException("NOT_FOUND");
            if (stored.ByteLength < 1 || stored.ByteLength > CaptureMethods.MaxImageBytes) return Fail(captures, log, stored, "");
            if (offset >= stored.ByteLength || offset % ChunkBytes != 0) throw new InvalidPayloadException();

            byte[] data;
            try
            {
                using var stream = new FileStream(stored.FilePath, FileMode.Open, FileAccess.Read, FileShare.Read);
                if (stream.Length != stored.ByteLength) return Fail(captures, log, stored, "");
                if (offset == 0)
                {
                    var actual = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
                    if (!string.Equals(actual, stored.Sha256, StringComparison.Ordinal)) return Fail(captures, log, stored, actual);
                    stream.Position = 0;
                }
                else stream.Position = offset;
                var length = (int)Math.Min(ChunkBytes, stored.ByteLength - offset);
                data = new byte[length];
                stream.ReadExactly(data);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                return Fail(captures, log, stored, "");
            }

            var next = offset + data.Length;
            return new ValueTask<JsonNode?>(new JsonObject
            {
                ["viewpointId"] = viewpointId.ToString("D"),
                ["sha256"] = stored.Sha256,
                ["byteLength"] = stored.ByteLength,
                ["offset"] = offset,
                ["dataBase64"] = Convert.ToBase64String(data),
                ["nextOffset"] = next >= stored.ByteLength ? null : next,
            });
        });

    private static long ParseOffset(JsonNode? n)
    {
        if (n is JsonValue v && v.TryGetValue<long>(out var l) && l >= 0) return l;
        throw new InvalidPayloadException();
    }

    private static ValueTask<JsonNode?> Fail(CaptureStore captures, IChannelLog? log, StoredViewpoint stored, string actual)
    {
        captures.Remove(stored.ViewpointId);
        log?.CaptureIntegrityFailed(stored.ViewpointId, Prefix(stored.Sha256), Prefix(actual));
        throw new ChannelErrorException("NOT_FOUND");
    }

    private static string Prefix(string hash) => hash.Length <= 8 ? hash : hash[..8];
}
