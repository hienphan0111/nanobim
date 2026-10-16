export interface AuthorizeUrlParams {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  nonce: string;
  challenge: string;
}

function parseUrl(value: string, what: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
}

export function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
  const endpoint = parseUrl(params.authorizationEndpoint, "authorizationEndpoint");
  if (endpoint.protocol !== "https:") {
    throw new Error("authorizationEndpoint must use https:");
  }
  const redirect = parseUrl(params.redirectUri, "redirectUri");
  if (redirect.protocol !== "http:" || redirect.hostname !== "127.0.0.1" || redirect.port === "") {
    throw new Error("redirectUri must be a loopback http://127.0.0.1:<port>/ URL");
  }

  const url = new URL(endpoint.toString());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}
