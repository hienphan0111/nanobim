/* GENERATED from docs/prd/contracts/schemas/agent-project-bindings.json by scripts/generate-types.mjs. Do not edit. */

/**
 * Payload of the pipe-only method agent.setProjectBindings (desktop main to agent, never renderer-callable). The list replaces the project's binding list atomically, and an empty list clears it. The reply result is the empty object, validated by agent-device-credential-clear.json, as for the credential methods. The payload carries no token. The key of a binding is (identityKind, documentKey), never a name. Uniqueness of bindingId and of (identityKind, documentKey) within bindings is not expressible in JSON Schema; the agent enforces it. Binding ids and documentKeys are never logged.
 */
export interface AgentProjectBindings {
  projectId: string;
  /**
   * @maxItems 1000
   */
  bindings: {
    bindingId: string;
    identityKind: "STANDALONE" | "CENTRAL" | "CLOUD" | "SESSION_ONLY";
    documentKey: string;
  }[];
}
