using System.Text;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Channel;
using Xunit;

namespace NanoBIM.Agent.Tests.Channel;

public class FrameCodecTests
{
    private static string FixtureDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "agent", "NanoBIM.Agent.sln")))
        {
            dir = dir.Parent;
        }
        Assert.NotNull(dir);
        return Path.Combine(dir.FullName, "docs", "prd", "contracts", "examples", "agent-channel");
    }

    public static IEnumerable<object[]> RoundTripFixtures() =>
        Directory.GetFiles(FixtureDir(), "*.frame.json")
            .Where(f => JsonNode.Parse(File.ReadAllText(f))!.AsObject().ContainsKey("json"))
            .Select(f => new object[] { Path.GetFileName(f) });

    private static byte[] Frame(byte[] body)
    {
        var buf = new byte[4 + body.Length];
        BitConverter.GetBytes((uint)body.Length).CopyTo(buf, 0);
        body.CopyTo(buf, 4);
        return buf;
    }

    private static byte[] Frame(string json) => Frame(Encoding.UTF8.GetBytes(json));

    private static Task<JsonObject?> Read(byte[] bytes) =>
        FrameCodec.ReadAsync(new MemoryStream(bytes), CancellationToken.None).AsTask();

    private static async Task<FrameErrorCode> CodeOf(byte[] bytes)
    {
        var ex = await Assert.ThrowsAsync<FrameException>(() => Read(bytes));
        return ex.Code;
    }

    [Theory]
    [MemberData(nameof(RoundTripFixtures))]
    public async Task Fixture_decodes_and_encodes_byte_identical(string name)
    {
        var fixture = JsonNode.Parse(File.ReadAllText(Path.Combine(FixtureDir(), name)))!.AsObject();
        var hex = Convert.FromHexString(fixture["hex"]!.GetValue<string>());
        var expected = fixture["json"]!.AsObject();

        var decoded = await Read(hex);
        Assert.True(JsonNode.DeepEquals(expected, decoded));
        Assert.Equal(hex, FrameCodec.Encode(expected));
    }

    [Fact]
    public async Task Oversize_fixture_fails_after_reading_only_the_header()
    {
        var fixture = JsonNode.Parse(File.ReadAllText(Path.Combine(FixtureDir(), "oversize-header.frame.json")))!.AsObject();
        var hex = Convert.FromHexString(fixture["hex"]!.GetValue<string>());
        var stream = new LimitedReadStream(hex, 4);
        var ex = await Assert.ThrowsAsync<FrameException>(() => FrameCodec.ReadAsync(stream, CancellationToken.None).AsTask());
        Assert.Equal(FrameErrorCode.FrameTooLarge, ex.Code);
    }

    [Fact]
    public async Task Max_uint32_header_is_too_large()
    {
        var stream = new LimitedReadStream(new byte[] { 0xFF, 0xFF, 0xFF, 0xFF }, 4);
        var ex = await Assert.ThrowsAsync<FrameException>(() => FrameCodec.ReadAsync(stream, CancellationToken.None).AsTask());
        Assert.Equal(FrameErrorCode.FrameTooLarge, ex.Code);
    }

    [Fact]
    public async Task Length_exactly_max_is_accepted()
    {
        const string prefix = "{\"a\":\"";
        const string suffix = "\"}";
        var fill = new string('x', FrameCodec.MaxFrameBytes - prefix.Length - suffix.Length);
        var body = Encoding.UTF8.GetBytes(prefix + fill + suffix);
        Assert.Equal(FrameCodec.MaxFrameBytes, body.Length);
        var decoded = await Read(Frame(body));
        Assert.Equal(fill, decoded!["a"]!.GetValue<string>());
    }

    [Fact]
    public void Encode_over_max_is_too_large()
    {
        var frame = new JsonObject { ["a"] = new string('x', FrameCodec.MaxFrameBytes) };
        var ex = Assert.Throws<FrameException>(() => FrameCodec.Encode(frame));
        Assert.Equal(FrameErrorCode.FrameTooLarge, ex.Code);
    }

    [Fact]
    public async Task Invalid_utf8_body()
    {
        var body = new byte[] { 0x7B, 0x22, 0x61, 0x22, 0x3A, 0x22, 0xC3, 0x28, 0x22, 0x7D };
        Assert.Equal(FrameErrorCode.InvalidUtf8, await CodeOf(Frame(body)));
    }

    [Fact]
    public async Task Bom_prefixed_body_is_invalid_json()
    {
        var body = new byte[] { 0xEF, 0xBB, 0xBF }.Concat(Encoding.UTF8.GetBytes("{}")).ToArray();
        Assert.Equal(FrameErrorCode.InvalidJson, await CodeOf(Frame(body)));
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("\"x\"")]
    [InlineData("1")]
    [InlineData("null")]
    public async Task Non_object_body(string json) =>
        Assert.Equal(FrameErrorCode.NotAnObject, await CodeOf(Frame(json)));

    [Theory]
    [InlineData("{")]
    [InlineData("{\"a\":1,\"a\":2}")]
    [InlineData("{\"o\":{\"a\":1,\"a\":2}}")]
    [InlineData("[{\"a\":1,\"a\":2}]")]
    public async Task Invalid_json_body(string json) =>
        Assert.Equal(FrameErrorCode.InvalidJson, await CodeOf(Frame(json)));

    [Fact]
    public async Task Same_key_in_different_objects_is_allowed()
    {
        var decoded = await Read(Frame("{\"a\":{\"a\":1},\"b\":{\"a\":2}}"));
        Assert.NotNull(decoded);
    }

    [Fact]
    public async Task Too_deep_is_invalid_json()
    {
        var json = string.Concat(Enumerable.Repeat("{\"a\":", 70)) + "1" + new string('}', 70);
        Assert.Equal(FrameErrorCode.InvalidJson, await CodeOf(Frame(json)));
    }

    [Fact]
    public async Task One_byte_at_a_time_decodes_the_same()
    {
        var bytes = Frame("{\"k\":[1,2,3],\"s\":\"é\"}");
        var decoded = await FrameCodec.ReadAsync(new OneByteStream(bytes), CancellationToken.None);
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse("{\"k\":[1,2,3],\"s\":\"é\"}"), decoded));
    }

    [Fact]
    public async Task Two_frames_back_to_back_decode_in_order()
    {
        var stream = new MemoryStream(Frame("{\"n\":1}").Concat(Frame("{\"n\":2}")).ToArray());
        var first = await FrameCodec.ReadAsync(stream, CancellationToken.None);
        var second = await FrameCodec.ReadAsync(stream, CancellationToken.None);
        var end = await FrameCodec.ReadAsync(stream, CancellationToken.None);
        Assert.Equal(1, first!["n"]!.GetValue<int>());
        Assert.Equal(2, second!["n"]!.GetValue<int>());
        Assert.Null(end);
    }

    [Fact]
    public async Task Eof_inside_header_is_truncated() =>
        Assert.Equal(FrameErrorCode.TruncatedFrame, await CodeOf(new byte[] { 1, 0 }));

    [Fact]
    public async Task Eof_inside_body_is_truncated() =>
        Assert.Equal(FrameErrorCode.TruncatedFrame, await CodeOf(Frame("{\"a\":1}").Take(7).ToArray()));

    [Fact]
    public async Task Eof_at_boundary_is_null() => Assert.Null(await Read(Array.Empty<byte>()));

    [Fact]
    public void Encode_matches_JSON_stringify_for_relaxed_escaping()
    {
        // JSON.stringify({s:"+<>&'é"}) => {"s":"+<>&'é"}
        var expected = Convert.FromHexString("0f0000007b2273223a222b3c3e2627c3a9227d");
        var frame = new JsonObject { ["s"] = "+<>&'é" };
        Assert.Equal(expected, FrameCodec.Encode(frame));
    }

    [Fact]
    public async Task WriteAsync_writes_header_and_body()
    {
        var frame = new JsonObject { ["a"] = 1 };
        var ms = new MemoryStream();
        await FrameCodec.WriteAsync(ms, frame, CancellationToken.None);
        Assert.Equal(FrameCodec.Encode(frame), ms.ToArray());
    }

    private sealed class OneByteStream(byte[] data) : MemoryStream(data)
    {
        public override int Read(byte[] buffer, int offset, int count) => base.Read(buffer, offset, Math.Min(1, count));
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) =>
            base.ReadAsync(buffer[..Math.Min(1, buffer.Length)], ct);
    }

    private sealed class LimitedReadStream(byte[] bytes, int limit) : MemoryStream(bytes)
    {
        private int _requested;
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
        {
            // Count requested bytes so an attempted body read fails even at EOF.
            _requested += buffer.Length;
            Assert.True(_requested <= limit, "requested more than the header");
            return base.ReadAsync(buffer, ct);
        }
    }
}
