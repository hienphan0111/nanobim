import type { UserPreferences } from "./preferences.js";

export type ToastNotification = { type: string };

/**
 * mandatoryTypes comes from server policy (POLICY_NOTIFICATION_REQUIRED);
 * mandatory types are always shown. Preferences only affect toasts, never
 * the inbox or audit list.
 */
export function shouldShowToast(
  notification: ToastNotification,
  prefs: Pick<UserPreferences, "toast">,
  mandatoryTypes: Iterable<string>,
): boolean {
  if (new Set(mandatoryTypes).has(notification.type)) return true;
  return prefs.toast[notification.type] !== false;
}
