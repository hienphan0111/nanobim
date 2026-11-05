using System.Text.Json.Nodes;
using NanoBIM.Agent.Snapshots;
using NanoBIM.Agent.Tests.Handshake;
using Xunit;

namespace NanoBIM.Agent.Tests.Snapshots;

public class ScopeHashTests
{
    [Fact]
    public void Reproduces_the_contract_example_hash()
    {
        var ex = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures.ContractsDir, "examples", "snapshot-request.json")))!.AsObject();
        var scope = ex["scope"]!.AsObject();
        var hash = ScopeHash.Compute(
            scope["kind"]!.GetValue<string>(),
            scope["elementRefs"]!.AsArray().Select(n => n!.GetValue<string>()),
            null,
            scope["includeLinks"]!.GetValue<bool>(),
            ex["fields"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.Equal(scope["scopeHash"]!.GetValue<string>(), hash);
    }

    [Fact]
    public void Dedupes_and_sorts_refs_and_fields()
    {
        Assert.Equal(
            ScopeHash.Compute("EXPLICIT_IDS", new[] { "a", "b" }, null, false, new[] { "x", "y" }),
            ScopeHash.Compute("EXPLICIT_IDS", new[] { "b", "a", "b" }, null, false, new[] { "y", "x", "y" }));
        Assert.NotEqual(
            ScopeHash.Compute("EXPLICIT_IDS", new[] { "a" }, null, false, new[] { "x" }),
            ScopeHash.Compute("EXPLICIT_IDS", new[] { "a" }, "v", false, new[] { "x" }));
    }
}
