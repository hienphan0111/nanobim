using System.Buffers.Binary;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Channel;

public enum FrameErrorCode
{
    FrameTooLarge,
    InvalidUtf8,
    InvalidJson,
    NotAnObject,
    TruncatedFrame,
}

public sealed class FrameException : Exception
{
    public FrameException(FrameErrorCode code, string message, Exception? inner = null)
        : base(message, inner)
    {
        Code = code;
    }

    public FrameErrorCode Code { get; }
}

/// <summary>
/// uint32 little-endian length + strict UTF-8 JSON object; mirrors packages/agent-channel/src/frame-codec.ts.
/// </summary>
public static class FrameCodec
{
    public const int MaxFrameBytes = 1_048_576;
    private const int HeaderBytes = 4;

    private static readonly JsonSerializerOptions EncodeOptions = new()
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static byte[] Encode(JsonObject frame)
    {
#if NET
        ArgumentNullException.ThrowIfNull(frame);
#else
        if (frame is null) throw new ArgumentNullException(nameof(frame));
#endif
        var body = Encoding.UTF8.GetBytes(frame.ToJsonString(EncodeOptions));
        if (body.Length > MaxFrameBytes)
        {
            throw new FrameException(FrameErrorCode.FrameTooLarge, $"payload {body.Length} exceeds {MaxFrameBytes}");
        }
        var buffer = new byte[HeaderBytes + body.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(buffer, (uint)body.Length);
        body.CopyTo(buffer, HeaderBytes);
        return buffer;
    }

    public static async ValueTask<JsonObject?> ReadAsync(Stream stream, CancellationToken ct)
    {
#if NET
        ArgumentNullException.ThrowIfNull(stream);
#else
        if (stream is null) throw new ArgumentNullException(nameof(stream));
#endif
        var header = new byte[HeaderBytes];
        var got = await ReadFullyAsync(stream, header, ct).ConfigureAwait(false);
        if (got == 0) return null;
        if (got < HeaderBytes)
        {
            throw new FrameException(FrameErrorCode.TruncatedFrame, "EOF inside frame header");
        }
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (length > MaxFrameBytes)
        {
            throw new FrameException(FrameErrorCode.FrameTooLarge, $"frame length {length} exceeds {MaxFrameBytes}");
        }
        var body = new byte[length];
        if (await ReadFullyAsync(stream, body, ct).ConfigureAwait(false) < body.Length)
        {
            throw new FrameException(FrameErrorCode.TruncatedFrame, "EOF inside frame body");
        }
        return Parse(body);
    }

    public static async ValueTask WriteAsync(Stream stream, JsonObject frame, CancellationToken ct)
    {
#if NET
        ArgumentNullException.ThrowIfNull(stream);
#else
        if (stream is null) throw new ArgumentNullException(nameof(stream));
#endif
#if NET
        await stream.WriteAsync(Encode(frame), ct).ConfigureAwait(false);
#else
        var encoded = Encode(frame);
        await stream.WriteAsync(encoded, 0, encoded.Length, ct).ConfigureAwait(false);
#endif
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    private static JsonObject Parse(byte[] body)
    {
        string text;
        try
        {
            text = new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(body);
        }
        catch (DecoderFallbackException ex)
        {
            throw new FrameException(FrameErrorCode.InvalidUtf8, "frame payload is not valid UTF-8", ex);
        }

        JsonNode? node;
        try
        {
            node = JsonNode.Parse(text);
            RejectDuplicateKeys(body);
        }
        catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
        {
            throw new FrameException(FrameErrorCode.InvalidJson, "frame payload is not valid JSON", ex);
        }

        return node as JsonObject
            ?? throw new FrameException(FrameErrorCode.NotAnObject, "frame payload is not a JSON object");
    }

    // JsonNode.Parse may keep the last duplicate silently; a token pass guarantees rejection.
    private static void RejectDuplicateKeys(byte[] body)
    {
        var reader = new Utf8JsonReader(body);
        var scopes = new Stack<HashSet<string>?>();
        while (reader.Read())
        {
            switch (reader.TokenType)
            {
                case JsonTokenType.StartObject:
                    scopes.Push(new HashSet<string>(StringComparer.Ordinal));
                    break;
                case JsonTokenType.StartArray:
                    scopes.Push(null);
                    break;
                case JsonTokenType.EndObject:
                case JsonTokenType.EndArray:
                    scopes.Pop();
                    break;
                case JsonTokenType.PropertyName:
                    if (!scopes.Peek()!.Add(reader.GetString()!))
                    {
                        throw new JsonException("duplicate property name");
                    }
                    break;
            }
        }
    }

    private static async ValueTask<int> ReadFullyAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var total = 0;
        while (total < buffer.Length)
        {
#if NET
            var n = await stream.ReadAsync(buffer.AsMemory(total), ct).ConfigureAwait(false);
#else
            var n = await stream.ReadAsync(buffer, total, buffer.Length - total, ct).ConfigureAwait(false);
#endif
            if (n == 0) break;
            total += n;
        }
        return total;
    }
}
