import { DEFAULT_PREFERENCES } from "@mach-bim/settings-core";

/** `yyyy-mm-dd hh:mm:ss` in `timeZone`; throws RangeError for an unknown zone. */
export function formatZoned(date: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Display-timezone formatting for times without a project; an invalid date is returned unchanged. */
export function formatInZone(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return formatZoned(date, timeZone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return formatZoned(date, DEFAULT_PREFERENCES.timezoneDisplay);
  }
}
