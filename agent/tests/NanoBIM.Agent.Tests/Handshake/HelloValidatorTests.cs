using System.Text.Json;
using System.Text.Json.Nodes;
using NanoBIM.Agent.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Handshake;

public class HelloValidatorTests
{
    private static bool Valid(JsonObject payload) =>
        HelloValidator.TryValidate(JsonSerializer.SerializeToElement(payload), out _);

    private static JsonObject With(string name, JsonNode? value)
    {
        var o = Fixtures.HelloExample();
        o[name] = value;
        return o;
    }

    private static JsonArray Caps(int n) => new(Enumerable.Range(0, n).Select(i => (JsonNode)JsonValue.Create($"cap.{i}")!).ToArray());

    [Fact]
    public void Schema_example_passes() => Assert.True(Valid(Fixtures.HelloExample()));

    [Theory]
    [InlineData("channelVersion", "1.00000000000000001", false)]
    [InlineData("clientProcessId", "1.00000000000000001", false)]
    [InlineData("clientProcessId", "2147483647.0000001", false)]
    [InlineData("channelVersion", "10e-1", true)]
    [InlineData("clientProcessId", "21474836470e-1", true)]
    public void Numeric_tokens_are_validated_without_rounding(string field, string token, bool expected)
    {
        Assert.Equal(expected, Valid(With(field, JsonNode.Parse(token))));
    }

    [Fact]
    public void Duplicate_property_cannot_replace_a_required_property()
    {
        var json = Without("nonce").ToJsonString();
        using var doc = JsonDocument.Parse(json[..^1] + ",\"channelVersion\":1}");
        Assert.False(HelloValidator.TryValidate(doc.RootElement, out _));
    }

    [Fact]
    public void Non_object_fails() =>
        Assert.False(HelloValidator.TryValidate(JsonSerializer.SerializeToElement(new[] { 1 }), out _));

    [Fact]
    public void Boundary_values_pass()
    {
        Assert.True(Valid(With("clientProcessId", int.MaxValue)));
        Assert.True(Valid(With("clientProcessId", 1)));
        Assert.True(Valid(With("requestedCapabilities", Caps(64))));
        Assert.True(Valid(With("requestedCapabilities", new JsonArray())));
        Assert.True(Valid(With("requestedCapabilities", new JsonArray(new string('x', 200)))));
        Assert.True(Valid(With("clientInstanceId", Guid.NewGuid().ToString("D"))));
    }

    public static IEnumerable<object[]> Invalid()
    {
        yield return new object[] { "channelVersion 2", With("channelVersion", 2) };
        yield return new object[] { "channelVersion string", With("channelVersion", "1") };
        yield return new object[] { "uppercase nonce", With("nonce", new string('A', 64)) };
        yield return new object[] { "63-char hash", With("clientBuildHash", new string('a', 63)) };
        yield return new object[] { "65-char hash", With("expectedAgentBuildHash", new string('a', 65)) };
        yield return new object[] { "non-string hash", With("nonce", 5) };
        yield return new object[] { "bad uuid", With("clientInstanceId", "not-a-uuid") };
        yield return new object[] { "braced uuid", With("clientInstanceId", "{00000000-0000-4000-8000-000000000101}") };
        yield return new object[] { "pid 0", With("clientProcessId", 0) };
        yield return new object[] { "pid -1", With("clientProcessId", -1) };
        yield return new object[] { "pid 1.5", With("clientProcessId", 1.5) };
        yield return new object[] { "pid too large", With("clientProcessId", (long)int.MaxValue + 1) };
        yield return new object[] { "pid string", With("clientProcessId", "7") };
        yield return new object[] { "duplicate capability", With("requestedCapabilities", new JsonArray("a", "a")) };
        yield return new object[] { "65 capabilities", With("requestedCapabilities", Caps(65)) };
        yield return new object[] { "empty capability", With("requestedCapabilities", new JsonArray("")) };
        yield return new object[] { "201-char capability", With("requestedCapabilities", new JsonArray(new string('x', 201))) };
        yield return new object[] { "non-string capability", With("requestedCapabilities", new JsonArray(1)) };
        yield return new object[] { "capabilities not array", With("requestedCapabilities", "a") };
        yield return new object[] { "extra property", With("extra", true) };
        yield return new object[] { "missing property", Without("nonce") };
    }

    private static JsonObject Without(string name)
    {
        var o = Fixtures.HelloExample();
        o.Remove(name);
        return o;
    }

    [Theory]
    [MemberData(nameof(Invalid))]
    public void Rule_violation_fails(string _, JsonObject payload) => Assert.False(Valid(payload));
}
