using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace NanoBIM.Agent.Snapshots;

/// <summary>
/// Canonical scope hash (snapshot-request.json): lowercase hex SHA-256 of the UTF-8 bytes of compact JSON with keys
/// {"kind","elementRefs","viewUniqueId","includeLinks","fields"}. Refs and fields are deduped and ordinal-sorted.
/// </summary>
public static class ScopeHash
{
    private static readonly JsonWriterOptions Compact = new() { Indented = false, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static string Compute(string kind, IEnumerable<string> elementRefs, string? viewUniqueId, bool includeLinks, IEnumerable<string> fields)
    {
        ArgumentNullException.ThrowIfNull(kind);
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var w = new Utf8JsonWriter(buffer, Compact))
        {
            w.WriteStartObject();
            w.WriteString("kind", kind);
            w.WriteStartArray("elementRefs");
            foreach (var r in DedupSort(elementRefs)) w.WriteStringValue(r);
            w.WriteEndArray();
            if (viewUniqueId is null) w.WriteNull("viewUniqueId"); else w.WriteString("viewUniqueId", viewUniqueId);
            w.WriteBoolean("includeLinks", includeLinks);
            w.WriteStartArray("fields");
            foreach (var f in DedupSort(fields)) w.WriteStringValue(f);
            w.WriteEndArray();
            w.WriteEndObject();
        }
        return Convert.ToHexString(SHA256.HashData(buffer.WrittenSpan)).ToLowerInvariant();
    }

    public static string[] DedupSort(IEnumerable<string> values) =>
        values.Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();
}
