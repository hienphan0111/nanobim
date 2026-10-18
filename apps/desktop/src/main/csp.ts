import { buildCsp, type BuildMode } from "@mach-bim/desktop-policy";

interface HeadersDetails {
  responseHeaders?: Record<string, string[]>;
}
type HeadersCallback = (response: { responseHeaders: Record<string, string[]> }) => void;

/** Replaces any Content-Security-Policy on responses with the policy-built one. */
export function cspHeadersListener(mode: BuildMode) {
  const csp = buildCsp({ mode });
  return (details: HeadersDetails, callback: HeadersCallback): void => {
    const headers = Object.fromEntries(
      Object.entries(details.responseHeaders ?? {}).filter(
        ([name]) => name.toLowerCase() !== "content-security-policy",
      ),
    );
    callback({ responseHeaders: { ...headers, "Content-Security-Policy": [csp] } });
  };
}
