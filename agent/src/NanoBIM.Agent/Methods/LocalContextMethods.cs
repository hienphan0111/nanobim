using System.Collections.Frozen;
using System.Globalization;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using NanoBIM.Agent.Channel;
using NanoBIM.Agent.Credentials;
using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Methods;

public static class LocalContextMethods
{
    public const string HandshakeName = "local.localHandshake";
    public const string ContextName = "local.localContext";
    public static readonly IReadOnlySet<int> SupportedRevitMajors = new[] { 2022, 2024, 2025, 2026, 2027 }.ToFrozenSet();
    private const int MinNonceCodePoints = 16;
    private static readonly Regex Hash = new(@"^[a-f0-9]{64}\z", RegexOptions.CultureInvariant);
    private static readonly string[] HandshakeKeys =
        { "workerBuildHash", "expectedAdapterBuildHash", "adapterContractVersion", "nonce", "projectId" };

    public static void Register(
        MethodRegistry registry,
        IBuildHashProvider buildHash,
        DeviceCredentialStore credentials,
        LocalHandshakeStore handshakes,
        ProjectBindingStore bindings,
        AdapterSessionRegistry sessions,
        TimeProvider time)
    {
        registry.Register(HandshakeName, (payload, _) =>
        {
            var (workerHash, expectedHash, contractVersion, projectId) = ParseHandshake(payload);
            if (!string.Equals(workerHash, buildHash.BuildHash, StringComparison.Ordinal)) throw new ChannelErrorException("AGENT_BUILD_HASH_MISMATCH");
            if (!credentials.TryGet(out var credential)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");
            handshakes.Put(projectId, new StoredHandshake(expectedHash, contractVersion));
            return new ValueTask<JsonNode?>(BuildResult(buildHash, credential, sessions, bindings, time, projectId, expectedHash, contractVersion));
        });
        registry.Register(ContextName, (payload, _) =>
        {
            var projectId = ParseContext(payload);
            if (!handshakes.TryGet(projectId, out var stored)) throw new ChannelErrorException("LOCAL_HANDSHAKE_REQUIRED");
            if (!credentials.TryGet(out var credential)) throw new ChannelErrorException("DEVICE_NOT_ENROLLED");
            return new ValueTask<JsonNode?>(BuildResult(buildHash, credential, sessions, bindings, time, projectId, stored.ExpectedAdapterBuildHash, stored.AdapterContractVersion));
        });
    }

    private static JsonNode BuildResult(
        IBuildHashProvider buildHash, DeviceCredentialStore.Credential credential, AdapterSessionRegistry sessions,
        ProjectBindingStore bindings, TimeProvider time, Guid projectId, string expectedAdapterBuildHash, string adapterContractVersion)
    {
        // shortcut: most recently connected session wins; multi-session selection comes with listModels/bindModel.
        var found = sessions.TryGetLatest(out var session);
        var state = found ? SessionState(session, expectedAdapterBuildHash) : "NO_REVIT";
        return new JsonObject
        {
            ["contractVersion"] = "2.1",
            ["deviceId"] = credential.DeviceId.ToString("D"),
            ["state"] = state,
            ["contexts"] = BuildContexts(sessions, bindings, projectId, expectedAdapterBuildHash),
            ["capabilities"] = new JsonArray(),
            ["checkedAt"] = time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
            ["workerBuildHash"] = buildHash.BuildHash,
            ["expectedAdapterBuildHash"] = expectedAdapterBuildHash,
            ["adapterBuildHash"] = found ? session.AdapterBuildHash : null,
            ["adapterContractVersion"] = adapterContractVersion,
            ["processId"] = found ? session.ProcessId : null,
        };
    }

    private static JsonArray BuildContexts(
        AdapterSessionRegistry sessions, ProjectBindingStore bindings, Guid projectId, string expectedAdapterBuildHash)
    {
        var contexts = new JsonArray();
        if (!bindings.TryGet(projectId, out var projectBindings) || projectBindings.Count == 0) return contexts;
        foreach (var (_, session, documents) in sessions.Snapshot())
        {
            if (SessionState(session, expectedAdapterBuildHash) != "READY") continue;
            foreach (var doc in documents.OrderBy(d => d.DocumentKey, StringComparer.Ordinal))
            {
                if (string.Equals(doc.IdentityKind, "SESSION_ONLY", StringComparison.Ordinal)) continue;
                var binding = projectBindings.FirstOrDefault(b =>
                    string.Equals(b.IdentityKind, doc.IdentityKind, StringComparison.Ordinal) &&
                    string.Equals(b.DocumentKey, doc.DocumentKey, StringComparison.Ordinal));
                if (binding is null) continue;
                contexts.Add(new JsonObject
                {
                    ["bindingId"] = binding.BindingId.ToString("D"),
                    ["sessionId"] = session.SessionId.ToString("D"),
                    ["documentKey"] = doc.DocumentKey,
                    ["epoch"] = doc.Epoch,
                    ["revitBuild"] = session.RevitBuild,
                });
            }
        }
        return contexts;
    }

    // UNSUPPORTED wins over RESTART_REVIT_REQUIRED: restarting cannot fix an unsupported lane.
    private static string SessionState(AdapterSession session, string expectedAdapterBuildHash)
    {
        if (!SupportedRevitMajors.Contains(session.RevitMajor)) return "UNSUPPORTED";
        if (!string.Equals(session.AdapterBuildHash, expectedAdapterBuildHash, StringComparison.Ordinal)) return "RESTART_REVIT_REQUIRED";
        return "READY";
    }

    private static (string WorkerHash, string ExpectedHash, string ContractVersion, Guid ProjectId) ParseHandshake(JsonNode? payload)
    {
        if (payload is not JsonObject obj || obj.Count != HandshakeKeys.Length) throw new InvalidPayloadException();
        var worker = ReadString(obj, "workerBuildHash");
        var expected = ReadString(obj, "expectedAdapterBuildHash");
        var version = ReadString(obj, "adapterContractVersion");
        var nonce = ReadString(obj, "nonce");
        var project = ReadString(obj, "projectId");
        if (!Hash.IsMatch(worker) || !Hash.IsMatch(expected)) throw new InvalidPayloadException();
        if (nonce.EnumerateRunes().Count() < MinNonceCodePoints) throw new InvalidPayloadException();
        return (worker, expected, version, ParseProjectId(project));
    }

    private static Guid ParseContext(JsonNode? payload)
    {
        if (payload is not JsonObject obj || obj.Count != 1) throw new InvalidPayloadException();
        return ParseProjectId(ReadString(obj, "projectId"));
    }

    private static Guid ParseProjectId(string s)
    {
        if (!Guid.TryParseExact(s, "D", out var g) || g.ToString("D") != s) throw new InvalidPayloadException();
        return g;
    }

    private static string ReadString(JsonObject obj, string name)
    {
        if (!obj.TryGetPropertyValue(name, out var node) || node is not JsonValue v || !v.TryGetValue<string>(out var s)) throw new InvalidPayloadException();
        return s;
    }
}
