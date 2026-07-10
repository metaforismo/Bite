import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { googleHealthConnections } from "../db/schema";
import type { Env } from "../types";
import { decryptGoogleSecret, encryptGoogleSecret } from "./google-health-crypto";
import { GoogleOAuthError, refreshGoogleAccessToken } from "./google-health-client";

const REFRESH_SKEW_MS = 5 * 60 * 1000;

export class GoogleConnectionUnavailableError extends Error {
  constructor(public readonly code: "not_connected" | "reauthorization_required" | "refresh_failed") {
    super(code);
    this.name = "GoogleConnectionUnavailableError";
  }
}

/** Returns a usable access token and serializes refreshes with tokenVersion CAS. */
export async function getValidGoogleAccessToken(
  env: Env,
  uid: string,
  now = Date.now()
): Promise<string> {
  return resolveGoogleAccessToken(env, uid, now, false, true);
}

/** Refreshes even an unexpired access token, used once after an API 401. */
export async function forceRefreshGoogleAccessToken(
  env: Env,
  uid: string,
  now = Date.now()
): Promise<string> {
  return resolveGoogleAccessToken(env, uid, now, true, true);
}

async function resolveGoogleAccessToken(
  env: Env,
  uid: string,
  now: number,
  forceRefresh: boolean,
  retryAfterRace: boolean
): Promise<string> {
  const db = drizzle(env.DB);
  const row = (await db.select().from(googleHealthConnections)
    .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
  if (!row) throw new GoogleConnectionUnavailableError("not_connected");
  if (row.status !== "connected") {
    throw new GoogleConnectionUnavailableError(
      row.status === "reauthorization_required" ? "reauthorization_required" : "not_connected"
    );
  }
  if (!forceRefresh && row.accessTokenExpiresAt > now + REFRESH_SKEW_MS) {
    return decryptGoogleSecret(row.encryptedAccessToken, uid, "access_token", "connection", env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY);
  }

  const refreshToken = await decryptGoogleSecret(
    row.encryptedRefreshToken, uid, "refresh_token", "connection", env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
  );
  try {
    const refreshed = await refreshGoogleAccessToken(env, refreshToken);
    const encryptedAccessToken = await encryptGoogleSecret(
      refreshed.accessToken, uid, "access_token", "connection", env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
    );
    const encryptedRefreshToken = refreshed.refreshToken
      ? await encryptGoogleSecret(
          refreshed.refreshToken, uid, "refresh_token", "connection", env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
        )
      : row.encryptedRefreshToken;
    const updated = await db.update(googleHealthConnections).set({
      encryptedAccessToken,
      encryptedRefreshToken,
      accessTokenExpiresAt: now + refreshed.expiresInSeconds * 1000,
      grantedScopesJSON: JSON.stringify(refreshed.grantedScopes ?? parseScopes(row.grantedScopesJSON)),
      tokenVersion: row.tokenVersion + 1,
      updatedAt: now,
      lastRefreshAt: now,
      errorCode: null,
    }).where(and(
      eq(googleHealthConnections.firebaseUid, uid),
      eq(googleHealthConnections.status, "connected"),
      eq(googleHealthConnections.tokenVersion, row.tokenVersion)
    )).returning({ tokenVersion: googleHealthConnections.tokenVersion });
    if (updated.length > 0) return refreshed.accessToken;
  } catch (error) {
    if (error instanceof GoogleOAuthError && error.code === "invalid_grant") {
      const current = (await db.select({
        tokenVersion: googleHealthConnections.tokenVersion,
        status: googleHealthConnections.status,
      }).from(googleHealthConnections)
        .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
      if (current && current.tokenVersion !== row.tokenVersion && retryAfterRace) {
        return resolveGoogleAccessToken(env, uid, now, false, false);
      }
      const marked = await db.update(googleHealthConnections).set({
        status: "reauthorization_required",
        errorCode: "invalid_grant",
        updatedAt: now,
      }).where(and(
        eq(googleHealthConnections.firebaseUid, uid),
        eq(googleHealthConnections.status, "connected"),
        eq(googleHealthConnections.tokenVersion, row.tokenVersion)
      )).returning({ status: googleHealthConnections.status });
      if (marked.length > 0) {
        throw new GoogleConnectionUnavailableError("reauthorization_required");
      }

      const latest = (await db.select({
        status: googleHealthConnections.status,
        tokenVersion: googleHealthConnections.tokenVersion,
      }).from(googleHealthConnections)
        .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
      if (latest?.status === "reauthorization_required") {
        throw new GoogleConnectionUnavailableError("reauthorization_required");
      }
      if (latest?.status === "connected" && latest.tokenVersion !== row.tokenVersion && retryAfterRace) {
        return resolveGoogleAccessToken(env, uid, now, false, false);
      }
      throw new GoogleConnectionUnavailableError("not_connected");
    }
    throw new GoogleConnectionUnavailableError("refresh_failed");
  }

  if (retryAfterRace) return resolveGoogleAccessToken(env, uid, now, false, false);
  throw new GoogleConnectionUnavailableError("refresh_failed");
}

function parseScopes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}
