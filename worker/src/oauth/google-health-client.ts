import { z } from "zod";
import type { Env } from "../types";

export const GOOGLE_HEALTH_SCOPES = [
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.settings.readonly",
] as const;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().max(86_400),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
  token_type: z.string().transform((value) => value.toLowerCase()).pipe(z.literal("bearer")),
}).passthrough();

const IdentitySchema = z.object({
  healthUserId: z.string().regex(/^[A-Za-z0-9-]{1,63}$/u),
}).passthrough();

export interface GoogleTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
  grantedScopes?: string[];
}

type Fetcher = typeof fetch;
let fetcher: Fetcher = fetch;

export function __setGoogleHealthFetchForTests(value: Fetcher | null): void {
  fetcher = value ?? fetch;
}

function requireHttpsURL(raw: string, name: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`${name} must be a credential-free HTTPS URL`);
  }
  return url;
}

export function googleAuthorizationURL(
  env: Env,
  state: string,
  codeChallenge: string,
  forceConsent = false
): string {
  const redirect = requireHttpsURL(env.GOOGLE_HEALTH_REDIRECT_URI, "GOOGLE_HEALTH_REDIRECT_URI");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", env.GOOGLE_HEALTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirect.toString());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("scope", GOOGLE_HEALTH_SCOPES.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (forceConsent) url.searchParams.set("prompt", "consent");
  return url.toString();
}

async function tokenRequest(env: Env, body: URLSearchParams): Promise<GoogleTokenResponse> {
  const response = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const errorCode = z.object({ error: z.string().optional() }).passthrough().safeParse(payload);
    throw new GoogleOAuthError(errorCode.success ? errorCode.data.error ?? "token_exchange_failed" : "token_exchange_failed", response.status);
  }
  const parsed = TokenResponseSchema.safeParse(payload);
  if (!parsed.success) throw new GoogleOAuthError("malformed_token_response", 502);
  const scopes = parsed.data.scope?.split(/\s+/u).filter(Boolean);
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresInSeconds: parsed.data.expires_in,
    grantedScopes: scopes ? [...new Set(scopes)].sort() : undefined,
  };
}

export function exchangeGoogleAuthorizationCode(
  env: Env,
  code: string,
  codeVerifier: string
): Promise<GoogleTokenResponse> {
  return tokenRequest(env, new URLSearchParams({
    client_id: env.GOOGLE_HEALTH_CLIENT_ID,
    client_secret: env.GOOGLE_HEALTH_CLIENT_SECRET,
    code,
    code_verifier: codeVerifier,
    grant_type: "authorization_code",
    redirect_uri: requireHttpsURL(env.GOOGLE_HEALTH_REDIRECT_URI, "GOOGLE_HEALTH_REDIRECT_URI").toString(),
  })).then((tokens) => ({
    ...tokens,
    grantedScopes: tokens.grantedScopes ?? [...GOOGLE_HEALTH_SCOPES],
  }));
}

export function refreshGoogleAccessToken(env: Env, refreshToken: string): Promise<GoogleTokenResponse> {
  return tokenRequest(env, new URLSearchParams({
    client_id: env.GOOGLE_HEALTH_CLIENT_ID,
    client_secret: env.GOOGLE_HEALTH_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  }));
}

export async function fetchGoogleHealthIdentity(accessToken: string): Promise<string> {
  const response = await fetcher("https://health.googleapis.com/v4/users/me/identity", {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new GoogleOAuthError("identity_fetch_failed", response.status);
  const parsed = IdentitySchema.safeParse(payload);
  if (!parsed.success) throw new GoogleOAuthError("malformed_identity_response", 502);
  return parsed.data.healthUserId;
}

export async function revokeGoogleToken(token: string): Promise<"revoked" | "already_revoked"> {
  const response = await fetcher("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });
  if (response.ok) return "revoked";
  const payload = await response.json().catch(() => null);
  const parsed = z.object({ error: z.string().optional() }).passthrough().safeParse(payload);
  if (response.status === 400 && parsed.success && parsed.data.error === "invalid_token") return "already_revoked";
  throw new GoogleOAuthError("revocation_failed", response.status);
}

export class GoogleOAuthError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super(code);
    this.name = "GoogleOAuthError";
  }
}
