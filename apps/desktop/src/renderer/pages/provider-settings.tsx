import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ProviderKind } from "@mach-bim/settings-core";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import {
  ProviderSettingsController,
  type ProviderDraftField,
  type ProviderSettingsApi,
} from "./provider-settings-controller.js";
import { providerFieldErrorMessages, providerKindLabels, providerSettingsMessages as t } from "./provider-settings-messages.js";

const KINDS: readonly ProviderKind[] = ["anthropic", "openai", "openai_compatible"];

/** Tenant-scoped provider form; the caller decides whether to render it (signed in + tenant scope id). */
export function ProviderSettingsSection({
  api,
  scopeId,
  offlineDecision,
}: {
  api: ProviderSettingsApi;
  scopeId: string;
  offlineDecision?: OfflineDecision;
}) {
  // Saving is a server mutation: blocked whenever the matrix blocks mutations (offline / expired token).
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controller, setController] = useState<ProviderSettingsController | null>(null);
  useEffect(() => {
    const c = new ProviderSettingsController(api, { canSubmit });
    setController(c);
    void c.load(scopeId);
    return () => c.dispose();
  }, [api, scopeId, canSubmit]);
  if (controller === null) return <p>{t.loading}</p>;
  return <ProviderSettingsContent controller={controller} scopeId={scopeId} blocked={blocked} />;
}

function formError(code: string, ready: boolean): string {
  if (code === "ETAG_MISSING") return t.etagMissing;
  return ready ? t.saveFailed : t.loadFailed;
}

function ProviderSettingsContent({
  controller,
  scopeId,
  blocked,
}: {
  controller: ProviderSettingsController;
  scopeId: string;
  blocked: boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  // The key is never in controller state: it lives here until the put settles.
  const [apiKey, setApiKey] = useState("");
  const apiKeyRef = useRef("");
  const hasKey = apiKey.trim() !== "";
  const clearKey = () => {
    apiKeyRef.current = "";
    setApiKey("");
  };
  const { draft, fieldErrors } = s;
  const ready = s.status === "ready";
  const fieldError = (field: ProviderDraftField) => {
    const code = fieldErrors[field];
    return code === undefined ? null : (
      <p id={`provider-${field}-error`} role="alert">
        {providerFieldErrorMessages[code as keyof typeof providerFieldErrorMessages] ?? providerFieldErrorMessages.invalid}
      </p>
    );
  };
  const describe = (field: ProviderDraftField) => ({
    "aria-invalid": fieldErrors[field] !== undefined,
    "aria-describedby": fieldErrors[field] !== undefined ? `provider-${field}-error` : undefined,
  });
  const messageText =
    s.message === null ? null : s.message === "offline" ? t.offline : t[s.message];
  const saveDisabled = (!s.dirty && !hasKey) || s.saving || blocked || !s.canSave;
  return (
    <section aria-labelledby="provider-settings-title">
      <h2 id="provider-settings-title">{t.title}</h2>
      {s.status === "loading" && <p>{t.loading}</p>}
      {s.error !== null && <p role="alert">{formError(s.error, ready)}</p>}
      {messageText !== null && <p role="status">{messageText}</p>}
      {blocked && <p id="provider-save-offline">{t.offline}</p>}
      {s.status === "error" && (
        <button type="button" onClick={() => void controller.load(scopeId)}>
          {t.reload}
        </button>
      )}
      {ready && (
        <form
          aria-labelledby="provider-settings-title"
          onSubmit={(e) => {
            e.preventDefault();
            const key = apiKeyRef.current.trim();
            if (key === "") void controller.save();
            else void controller.saveWithKey(key, clearKey);
          }}
        >
          <div>
            <label htmlFor="provider-kind">{t.kind}</label>
            <select
              id="provider-kind"
              value={draft.kind}
              disabled={s.saving}
              onChange={(e) => controller.setField("kind", e.target.value as ProviderKind)}
              {...describe("kind")}
            >
              {draft.kind === "" && <option value="" />}
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {providerKindLabels[k]}
                </option>
              ))}
            </select>
            {fieldError("kind")}
          </div>
          {draft.kind === "openai_compatible" && (
            <div>
              <label htmlFor="provider-baseUrl">{t.baseUrl}</label>
              <input
                id="provider-baseUrl"
                type="text"
                required
                value={draft.baseUrl}
                disabled={s.saving}
                onChange={(e) => controller.setField("baseUrl", e.target.value)}
                {...describe("baseUrl")}
              />
              {fieldError("baseUrl")}
            </div>
          )}
          <div>
            <label htmlFor="provider-defaultModel">{t.defaultModel}</label>
            <input
              id="provider-defaultModel"
              type="text"
              value={draft.defaultModel}
              disabled={s.saving}
              onChange={(e) => controller.setField("defaultModel", e.target.value)}
              {...describe("defaultModel")}
            />
            {fieldError("defaultModel")}
          </div>
          <div>
            <input
              id="provider-egressProjectDocuments"
              type="checkbox"
              checked={draft.egressProjectDocuments}
              disabled={s.saving}
              onChange={(e) => controller.setField("egressProjectDocuments", e.target.checked)}
              {...describe("egressProjectDocuments")}
            />
            <label htmlFor="provider-egressProjectDocuments">{t.egressProjectDocuments}</label>
            {fieldError("egressProjectDocuments")}
          </div>
          <div>
            <label htmlFor="provider-monthlyTokens">{t.monthlyTokens}</label>
            <input
              id="provider-monthlyTokens"
              type="number"
              value={draft.monthlyTokens}
              disabled={s.saving}
              onChange={(e) => controller.setField("monthlyTokens", e.target.value)}
              {...describe("monthlyTokens")}
            />
            {fieldError("monthlyTokens")}
          </div>
          <div>
            <label htmlFor="provider-monthlyCostUsd">{t.monthlyCostUsd}</label>
            <input
              id="provider-monthlyCostUsd"
              type="number"
              min="0"
              step="0.01"
              value={draft.monthlyCostUsd}
              disabled={s.saving}
              onChange={(e) => controller.setField("monthlyCostUsd", e.target.value)}
              {...describe("monthlyCostUsd")}
            />
            {fieldError("monthlyCostUsd")}
          </div>
          <div>
            <label htmlFor="provider-apiKey">{t.apiKey}</label>
            <input
              id="provider-apiKey"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              disabled={s.saving}
              onChange={(e) => {
                apiKeyRef.current = e.target.value;
                setApiKey(e.target.value);
              }}
            />
            <p id="provider-apiKey-status">{s.credentialRefs.length > 0 ? t.keySaved : t.keyMissing}</p>
          </div>
          <button type="submit" disabled={saveDisabled} aria-describedby={blocked ? "provider-save-offline" : undefined}>
            {s.saving ? t.saving : t.save}
          </button>
          <button type="button" disabled={!s.dirty || s.saving} onClick={() => controller.revert()}>
            {t.revert}
          </button>
          <button type="button" disabled aria-describedby="provider-test-reason">
            {t.testConnection}
          </button>
          <p id="provider-test-reason">{t.testConnectionDisabled}</p>
        </form>
      )}
    </section>
  );
}
