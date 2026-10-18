import {
  LogoutCoordinator,
  LoopbackCallbackError,
  TokenExchangeError,
  buildAuthorizeUrl,
  buildTokenRequest,
  checkIdTokenClaims,
  createPkce,
  exchangeCode,
  redactAuthSecrets,
  randomNonce,
  randomState,
  startLoopbackCallback,
} from "@mach-bim/desktop-auth";
import type {
  AuthSession,
  LoopbackCallback,
  LoopbackCallbackOptions,
  LoopbackErrorCode,
  TokenErrorCode,
  TokenFetch,
} from "@mach-bim/desktop-auth";
import type { AuthState } from "@mach-bim/bridge-core";
import type { DesktopConfig } from "./desktop-config.js";

export type AuthFailureCode = LoopbackErrorCode | TokenErrorCode | "CAPABILITY_NOT_ENABLED" | "INTERNAL";

export type SignInOutcome = { ok: true } | { ok: false; code: AuthFailureCode; message: string };

/** The injected fetch receives an abort signal so sign-out can cancel a stalled token exchange. */
export type AbortableTokenFetch = (url: string, init: Parameters<TokenFetch>[1] & { signal: AbortSignal }) => ReturnType<TokenFetch>;

export interface AuthControllerOptions {
  /** `undefined` (missing or invalid config) keeps the app signed out. */
  config: DesktopConfig | undefined;
  session: AuthSession;
  openBrowser: (url: string) => Promise<void>;
  fetch: AbortableTokenFetch;
  now: () => number;
  startLoopback?: (opts: LoopbackCallbackOptions) => Promise<LoopbackCallback>;
  /** Run on sign-out by a fresh `LogoutCoordinator`. */
  disposers?: Array<() => void | Promise<void>>;
  /** Receives one redacted line when the background flow fails. */
  log?: (line: string) => void;
}

export interface AuthController {
  /**
   * Starts the flow and resolves once the browser is open; the rest runs in the background and
   * ends in `AuthSession.signIn` or `SIGNED_OUT`. Failures before the browser opens are returned.
   */
  signIn(): Promise<SignInOutcome>;
  signOut(): Promise<void>;
  /** `AUTHENTICATING` while a sign-in is pending, otherwise the session state. */
  authState(): AuthState;
}

const fail = (code: AuthFailureCode, message: string): SignInOutcome => ({ ok: false, code, message });

export function createAuthController(options: AuthControllerOptions): AuthController {
  const { config, session, openBrowser, now } = options;
  const startLoopback = options.startLoopback ?? startLoopbackCallback;
  let launch: Promise<SignInOutcome> | undefined;
  let active: { cancel: () => void } | undefined;
  // Bumped by signOut; a flow that started under an older epoch yields to it.
  let epoch = 0;

  const logFailure = (code: string): void => {
    options.log?.(JSON.stringify(redactAuthSecrets({ event: "desktop.auth.signIn.failed", code })));
  };

  async function flow(cfg: DesktopConfig, myEpoch: number, opened: (outcome: SignInOutcome) => void): Promise<void> {
    const abort = new AbortController();
    let loopback: LoopbackCallback | undefined;
    const handle = {
      cancel: () => {
        abort.abort();
        loopback?.cancel();
      },
    };
    active = handle;
    const pkce = createPkce();
    const state = randomState();
    const nonce = randomNonce();
    try {
      // Reauthentication replaces the expired identity even if the new flow fails.
      await session.clear();
      if (myEpoch !== epoch) {
        opened({ ok: true });
        return;
      }
      loopback = await startLoopback({ expectedState: state });
      // Avoid an unhandled rejection if the loopback settles before it is awaited.
      loopback.result.catch(() => undefined);
      if (myEpoch !== epoch) {
        loopback.cancel();
        opened({ ok: true });
        return;
      }
      await openBrowser(
        buildAuthorizeUrl({
          authorizationEndpoint: cfg.authorizationEndpoint,
          clientId: cfg.clientId,
          redirectUri: loopback.redirectUri,
          scopes: cfg.scopes,
          state,
          nonce,
          challenge: pkce.challenge,
        }),
      );
      opened({ ok: true });
    } catch {
      loopback?.cancel();
      if (active === handle) {
        active = undefined;
        launch = undefined;
      }
      opened(fail("INTERNAL", "Internal error"));
      return;
    }
    const bound = loopback;
    try {
      const { code } = await bound.result;
      if (myEpoch !== epoch) return;
      const tokens = await exchangeCode(
        buildTokenRequest({
          tokenEndpoint: cfg.tokenEndpoint,
          clientId: cfg.clientId,
          code,
          redirectUri: bound.redirectUri,
          codeVerifier: pkce.verifier,
        }),
        (url, init) => options.fetch(url, { ...init, signal: abort.signal }),
        now,
      );
      // A sign-out during the exchange wins: late tokens are discarded.
      if (myEpoch !== epoch) return;
      const claims = checkIdTokenClaims(tokens.idToken, { issuer: cfg.issuer, clientId: cfg.clientId, nonce, now: now() });
      if (claims.sub === undefined || claims.sub === "") throw new TokenExchangeError("ID_TOKEN_CLAIM_INVALID");
      await session.signIn({
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
        expiresAt: tokens.expiresAt,
        userId: claims.sub,
        capabilities: [],
      });
    } catch (error) {
      if (myEpoch !== epoch) return;
      // Both error classes carry fixed, secret-free codes.
      logFailure(error instanceof LoopbackCallbackError || error instanceof TokenExchangeError ? error.code : "INTERNAL");
    } finally {
      bound.cancel();
      if (active === handle) {
        active = undefined;
        launch = undefined;
      }
    }
  }

  return {
    signIn() {
      if (!config) return Promise.resolve(fail("CAPABILITY_NOT_ENABLED", "Method is not enabled"));
      if (launch) return launch;
      if (session.state() === "SIGNED_IN") return Promise.resolve({ ok: true });
      let opened!: (outcome: SignInOutcome) => void;
      const current = new Promise<SignInOutcome>((res) => (opened = res));
      launch = current;
      void flow(config, epoch, opened).catch(() => {
        opened(fail("INTERNAL", "Internal error"));
        if (launch === current) launch = undefined;
      });
      return current;
    },

    async signOut() {
      epoch += 1;
      active?.cancel();
      active = undefined;
      launch = undefined;
      await new LogoutCoordinator({ session, disposers: options.disposers ?? [] }).logout();
    },

    authState() {
      return launch ? "AUTHENTICATING" : session.state();
    },
  };
}
