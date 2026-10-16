export const APP_ORIGIN = "app://mach-bim";

const APP_PROTOCOL = "app:";
const APP_HOST = "mach-bim";

export function isAppUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === APP_PROTOCOL &&
    parsed.hostname === APP_HOST &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === ""
  );
}
