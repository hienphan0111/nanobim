# Contracts v2.2

All operations tagged P1/P2/P3 in operation-catalog.csv have schema baseline in shared or local OpenAPI. They must pass contract gate P0; services are still NOT_IMPLEMENTED by this documentation task. P1 model registry uses local façade then synchronizes to shared API in P2; it does not require a production shared server at P1.

Use openapi.bundled.yaml or local-openapi.bundled.yaml offline: all schemas under components, no external refs. mcp-tools.bundled.json fully resolves tool schemas. contracts-complete.zip includes external-file variants and schemas/examples. Never pass the registry wrapper as MCP tools/list unchanged.

Lists are caller/filter-bound keyset pagination, limit1–100. Existing versioned resources require If-Match; idempotent read-state ACK uses actor+eventId and Idempotency-Key, not a shared resource revision. Settings provider tests are capability-gated P4 even though P2 settings endpoint supports metadata/MCP/local tests. Cross-field rules: calcRunId must be null before P5; after P5 it must point to immutable same-project CalculationRun. JSON Schema validity alone does not authorize or validate all domain relationships.

Signed download URLs already issued remain usable until their short TTL unless object gateway supports revocation; no new grants after ACL revoke. Production policy must choose gateway proxy for immediate byte revocation. SSE data follows event-envelope; id/event/data frames plus heartbeat comments, duplicate delivery allowed and expired cursor410. Sample URLs are example.invalid, synthetic UUID/hash values are not real approvals.

## Electron desktop bridge v1

desktop-bridge.json maps every schema-baseline shared/local API to explicit typed bridge method; desktop-bridge.bundled.json resolves all schema references offline. desktop-command/result/event schemas are discriminated unions. Native methods have narrow payloads; no arbitrary IPC/URL proxy. Main validates sender/frame/origin/session and method availability; backend/agent still authorize. HTTP local OpenAPI is a development projection; production IPC uses named pipes.

Wire compatibility: spec2.2 and API info2.2.0 do not change REST /v2 or Revit context contractVersion2.1. release-manifest/agent-channel schemas are new boundaries. All examples synthetic, signature/build placeholders must never be shipped. Domain checks supplement schemas: cross-field revision/tenant, issuer/audience, trusted feed/signatures, frame sizes, field handles and idempotent intent binding.
