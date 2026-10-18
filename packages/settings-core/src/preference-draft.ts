import type { UserPreferences } from "./preferences.js";

export type PreferenceDraft = {
  current(): UserPreferences;
  edit(patch: Partial<UserPreferences>): void;
  isDirty(): boolean;
  discard(): void;
  commit(): UserPreferences;
};

function clone(p: UserPreferences): UserPreferences {
  return { ...p, toast: { ...p.toast } };
}

function same(a: UserPreferences, b: UserPreferences): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(p: UserPreferences) {
  return { ...p, toast: Object.fromEntries(Object.entries(p.toast).sort(([x], [y]) => x.localeCompare(y))) };
}

export function createPreferenceDraft(saved: UserPreferences): PreferenceDraft {
  let base = clone(saved);
  let draft = clone(saved);
  return {
    current: () => clone(draft),
    edit(patch) {
      // An explicit `undefined` in a Partial must not erase a field.
      const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      draft = clone({ ...draft, ...defined, toast: { ...draft.toast, ...patch.toast } });
    },
    isDirty: () => !same(base, draft),
    discard() {
      draft = clone(base);
    },
    commit() {
      base = clone(draft);
      return clone(base);
    },
  };
}
