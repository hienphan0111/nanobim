import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_PREFERENCES, type ProviderKind } from "@mach-bim/settings-core";
import { formatInZone } from "../format-time.js";
import type { PreferencesStore } from "../preferences-store.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { markClean, markDirty } from "../dirty-state.js";
import {
  ProviderSettingsController,
  type ProviderDraftField,
  type ProviderSettingsApi,
} from "./provider-settings-controller.js";
import {
  providerFieldErrorMessages,
  providerKindLabels,
  providerSettingsMessages as t,
  providerTestErrorMessages,
  providerTestFallbackMessage,
  providerTestStateMessages,
} from "./provider-settings-messages.js";

const KINDS: readonly ProviderKind[] = ["anthropic", "openai", "openai_compatible"];
const NO_SUBSCRIBE = () => () => {};
const KEY_DIRTY_KEY = "provider-settings-key";

/** Tenant-scoped provider form; the caller decides whether to render it (signed in + tenant scope id). */
export function ProviderSettingsSection(props: {
  api: ProviderSettingsApi;
  scopeId: string;
  offlineDecision?: OfflineDecision;
  preferences?: PreferencesStore;
}) {
  // A scope change remounts, so a typed key and the controller never cross tenants.
  return <ScopedProviderSettings key={props.scopeId} {...props} />;
}

function ScopedProviderSettings({
  api,
  scopeId,
  offlineDecision,
  preferences,
}: {
  api: ProviderSettingsApi;
  scopeId: string;
  offlineDecision?: OfflineDecision;
  preferences?: PreferencesStore;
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
  return <ProviderSettingsContent controller={controller} scopeId={scopeId} blocked={blocked} preferences={preferences} />;
}

function formError(code: string, ready: boolean): string {
  if (code === "ETAG_MISSING") return t.etagMissing;
  return ready ? t.saveFailed : t.loadFailed;
}

function testMessage(messages: Readonly<Record<string, string>>, code: string): string {
  return Object.hasOwn(messages, code) ? messages[code]! : providerTestFallbackMessage;
}

function ProviderSettingsContent({
  controller,
  scopeId,
  blocked,
  preferences,
}: {
  controller: ProviderSettingsController;
  scopeId: string;
  blocked: boolean;
  preferences?: PreferencesStore;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  // The key is never in React or controller state: an uncontrolled input read through a ref, plus a
  // boolean "has a key" flag for the dirty/Save state.
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const [hasKey, setHasKey] = useState(false);
  // Credential edits stay outside the controller; hide their old or in-flight test until a new click.
  const [showTestFeedback, setShowTestFeedback] = useState(false);
  const { draft, fieldErrors } = s;
  const ready = s.status === "ready";
  // The form (and its input) unmounts outside "ready", so the flag must not outlive the typed text.
  useEffect(() => {
    if (!ready) setHasKey(false);
  }, [ready]);
  useEffect(() => {
    // Track the key separately so controller draft updates cannot clear its dirty guard.
    if (hasKey) markDirty(KEY_DIRTY_KEY);
    return () => markClean(KEY_DIRTY_KEY);
  }, [hasKey]);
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
  const timeZone = useSyncExternalStore(
    preferences?.subscribe ?? NO_SUBSCRIBE,
    () => preferences?.getState().timezoneDisplay ?? DEFAULT_PREFERENCES.timezoneDisplay,
  );
  const testDisabled = blocked || !s.canTest || hasKey;
  let testReason: string | null = null;
  if (blocked) testReason = t.offline;
  else if (s.dirty || hasKey) testReason = t.testUnsaved;
  const testResult = showTestFeedback ? s.testResult : null;
  const testError = showTestFeedback ? s.testError : null;
  // A test hash mismatch reloads through the controller's shared settings notice.
  const testReloaded = showTestFeedback && !s.testing && testResult === null && testError === null && s.message === "reloaded";
  const messageText = s.message !== null && !testReloaded ? t[s.message] : null;
  const testText: string[] = [];
  if (testResult !== null) {
    testText.push(testMessage(providerTestStateMessages, testResult.state));
    if (testResult.state === "FAILED" && testResult.errorCode !== null) {
      testText.push(testMessage(providerTestErrorMessages, testResult.errorCode));
    }
  } else if (testError !== null) {
    testText.push(testMessage(providerTestErrorMessages, testError));
  } else if (testReloaded) {
    testText.push(testMessage(providerTestErrorMessages, "CONFIG_HASH_MISMATCH"));
  }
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
            setShowTestFeedback(false);
            const input = apiKeyRef.current;
            const raw = input?.value ?? "";
            const key = raw.trim();
            if (key === "") {
              void controller.save();
              return;
            }
            // Synchronous: read, clear, then hand the key over. Nothing awaits while the DOM still holds it.
            if (input) input.value = "";
            setHasKey(false);
            void controller.saveWithKey(key, () => {
              if (input) input.value = raw;
              setHasKey(true);
            });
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
              ref={apiKeyRef}
              disabled={s.saving}
              onInput={(e) => {
                setHasKey(e.currentTarget.value.trim() !== "");
                setShowTestFeedback(false);
              }}
            />
            <p id="provider-apiKey-status">{s.credentialRefs.length > 0 ? t.keySaved : t.keyMissing}</p>
          </div>
          <button type="submit" disabled={saveDisabled} aria-describedby={blocked ? "provider-save-offline" : undefined}>
            {s.saving ? t.saving : t.save}
          </button>
          <button
            type="button"
            disabled={(!s.dirty && !hasKey) || s.saving}
            onClick={() => {
              if (apiKeyRef.current) apiKeyRef.current.value = "";
              setHasKey(false);
              controller.revert();
            }}
          >
            {t.revert}
          </button>
          <button
            type="button"
            disabled={testDisabled}
            aria-describedby={testReason !== null ? "provider-test-reason" : undefined}
            onClick={() => {
              setShowTestFeedback(true);
              void controller.testConnection();
            }}
          >
            {s.testing ? t.testing : t.testConnection}
          </button>
          {testReason !== null && <p id="provider-test-reason">{testReason}</p>}
          <div id="provider-test-result" role="status">
            {testText.map((line, i) => <p key={i}>{line}</p>)}
            {testResult !== null && (
              <p>
                {t.checkedAt}: {formatInZone(testResult.checkedAt, timeZone)}
              </p>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
