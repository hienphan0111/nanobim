using System.Text.Json;
using System.Text.Json.Nodes;

namespace NanoBIM.Agent.Tests.Handshake;

internal static class Fixtures
{
    public static string ContractsDir { get; } = FindContracts();

    private static string FindContracts()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "docs", "prd", "contracts");
            if (Directory.Exists(candidate)) return candidate;
        }
        throw new DirectoryNotFoundException("docs/prd/contracts not found above " + AppContext.BaseDirectory);
    }

    public static JsonObject HelloExample() =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(ContractsDir, "examples", "agent-channel-hello.json")))!.AsObject();

    public static byte[] HelloRequestFrameBytes()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractsDir, "examples", "agent-channel", "hello-request.frame.json")));
        return Convert.FromHexString(doc.RootElement.GetProperty("hex").GetString()!);
    }

    public const string ExpectedHash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
}
