import {
  LogoutCoordinator,
  LoopbackCallbackError,
  TokenExchangeError,
  buildAuthorizeUrl,
  buildTokenRequest,
  checkIdTokenClaims,
  createPkce,
  exchangeCode,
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

export interface AuthControllerOptions {
  /** `undefined` (missing or invalid config) keeps the app signed out. */
  config: DesktopConfig | undefined;
  session: AuthSession;
  openBrowser: (url: string) => Promise<void>;
  fetch: TokenFetch;
  now: () => number;
  startLoopback?: (opts: LoopbackCallbackOptions) => Promise<LoopbackCallback>;
  /** Run on sign-out by a fresh `LogoutCoordinator`. */
  disposers?: Array<() => void | Promise<void>>;
}

export interface AuthController {
  signIn(): Promise<SignInOutcome>;
  signOut(): Promise<void>;
  /** `AUTHENTICATING` while a sign-in is pending, otherwise the session state. */
  authState(): AuthState;
}

const fail = (code: AuthFailureCode, message: string): SignInOutcome => ({ ok: false, code, message });

export function createAuthController(options: AuthControllerOptions): AuthController {
  const { config, session, openBrowser, now } = options;
  const startLoopback = options.startLoopback ?? startLoopbackCallback;
  let pending: Promise<SignInOutcome> | undefined;
  let cancelPending: (() => void) | undefined;
  // Bumped by signOut; a flow that started under an older epoch yields to it.
  let epoch = 0;

  async function flow(cfg: DesktopConfig, myEpoch: number): Promise<SignInOutcome> {
    const pkce = createPkce();
    const state = randomState();
    const nonce = randomNonce();
    const loopback = await startLoopback({ expectedState: state });
    cancelPending = () => loopback.cancel();
    try {
      if (myEpoch !== epoch) return { ok: true };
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
      const { code } = await loopback.result;
      if (myEpoch !== epoch) return { ok: true };
      const tokens = await exchangeCode(
        buildTokenRequest({
          tokenEndpoint: cfg.tokenEndpoint,
          clientId: cfg.clientId,
          code,
          redirectUri: loopback.redirectUri,
          codeVerifier: pkce.verifier,
        }),
        options.fetch,
        now,
      );
      // A sign-out during the exchange wins: late tokens are discarded.
      if (myEpoch !== epoch) return { ok: true };
      const claims = checkIdTokenClaims(tokens.idToken, { issuer: cfg.issuer, clientId: cfg.clientId, nonce, now: now() });
      if (claims.sub === undefined || claims.sub === "") throw new TokenExchangeError("ID_TOKEN_CLAIM_INVALID");
      await session.signIn({
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
        expiresAt: tokens.expiresAt,
        userId: claims.sub,
        capabilities: [],
      });
      return { ok: true };
    } catch (error) {
      if (myEpoch !== epoch) return { ok: true };
      // Both error classes carry fixed, secret-free messages.
      if (error instanceof LoopbackCallbackError || error instanceof TokenExchangeError) {
        return fail(error.code, error.message);
      }
      return fail("INTERNAL", "Internal error");
    } finally {
      loopback.cancel();
    }
  }

  return {
    signIn() {
      if (!config) return Promise.resolve(fail("CAPABILITY_NOT_ENABLED", "Method is not enabled"));
      if (pending) return pending;
      if (session.state() === "SIGNED_IN") return Promise.resolve({ ok: true });
      const run: Promise<SignInOutcome> = flow(config, epoch)
        .catch(() => fail("INTERNAL", "Internal error"))
        .finally(() => {
          if (pending === run) {
            pending = undefined;
            cancelPending = undefined;
          }
        });
      pending = run;
      return run;
    },

    async signOut() {
      epoch += 1;
      cancelPending?.();
      pending = undefined;
      cancelPending = undefined;
      await new LogoutCoordinator({ session, disposers: options.disposers ?? [] }).logout();
    },

    authState() {
      return pending ? "AUTHENTICATING" : session.state();
    },
  };
}
