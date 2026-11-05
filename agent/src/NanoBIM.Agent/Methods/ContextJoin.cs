using NanoBIM.Agent.Handshake;

namespace NanoBIM.Agent.Methods;

/// <summary>One current context: a READY session, the pushed binding for the project, and a matching open document.</summary>
public sealed record CurrentContext(ProjectBinding Binding, AdapterSession Session, OpenDocument Document);

/// <summary>The f73 join shared by local.localContext and local.startSnapshot.</summary>
public static class ContextJoin
{
    // UNSUPPORTED wins over RESTART_REVIT_REQUIRED: restarting cannot fix an unsupported lane.
    public static string SessionState(AdapterSession session, string expectedAdapterBuildHash)
    {
        if (!LocalContextMethods.SupportedRevitMajors.Contains(session.RevitMajor)) return "UNSUPPORTED";
        if (!string.Equals(session.AdapterBuildHash, expectedAdapterBuildHash, StringComparison.Ordinal)) return "RESTART_REVIT_REQUIRED";
        return "READY";
    }

    public static IReadOnlyList<CurrentContext> Current(
        AdapterSessionRegistry sessions, ProjectBindingStore bindings, Guid projectId, string expectedAdapterBuildHash)
    {
        var result = new List<CurrentContext>();
        if (!bindings.TryGet(projectId, out var projectBindings) || projectBindings.Count == 0) return result;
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
                result.Add(new CurrentContext(binding, session, doc));
            }
        }
        return result;
    }
}
