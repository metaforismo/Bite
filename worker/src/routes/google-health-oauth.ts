import { Hono } from "hono";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  googleHealthConnections,
  googleHealthDeviceCaches,
  googleHealthOauthAttempts,
  googleHealthSyncCheckpoints,
  googleHealthSyncSeen,
  healthCivilObservations,
  healthObservations,
  users,
} from "../db/schema";
import { hasActiveDeletion } from "../privacy/barrier";
import {
  decryptGoogleSecret,
  encryptGoogleSecret,
  randomOAuthValue,
  sha256Base64Url,
  sha256Hex,
} from "../oauth/google-health-crypto";
import {
  exchangeGoogleAuthorizationCode,
  fetchGoogleHealthIdentity,
  GOOGLE_HEALTH_SCOPES,
  GoogleOAuthError,
  googleAuthorizationURL,
  revokeGoogleToken,
} from "../oauth/google-health-client";
import type { AppBindings, Env } from "../types";

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const ATTEMPT_RETENTION_MS = 24 * 60 * 60 * 1000;

export const googleHealthAuthenticatedRoutes = new Hono<AppBindings>();
export const googleHealthCallbackRoutes = new Hono<AppBindings>();

googleHealthAuthenticatedRoutes.post("/integrations/google-health/authorization-sessions", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  validateGoogleOAuthEnvironment(c.env);
  const now = Date.now();
  const db = drizzle(c.env.DB);
  await db.insert(users).values({ firebaseUid: uid, createdAt: now }).onConflictDoNothing();
  const connection = (await db.select({ status: googleHealthConnections.status, grantedScopesJSON: googleHealthConnections.grantedScopesJSON })
    .from(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
  if (connection?.status === "revocation_pending") {
    return c.json({ error: "revocation_in_progress" }, 409);
  }
  await cleanupExpiredGoogleHealthOauthAttempts(c.env, now);
  await db.update(googleHealthOauthAttempts).set({ status: "expired", completedAt: now, errorCode: "expired" })
    .where(and(
      eq(googleHealthOauthAttempts.firebaseUid, uid),
      eq(googleHealthOauthAttempts.status, "pending"),
      lt(googleHealthOauthAttempts.expiresAt, now)
    ));
  const active = (await db.select({
    id: googleHealthOauthAttempts.id,
    expiresAt: googleHealthOauthAttempts.expiresAt,
  }).from(googleHealthOauthAttempts).where(and(
    eq(googleHealthOauthAttempts.firebaseUid, uid),
    eq(googleHealthOauthAttempts.status, "pending")
  )).limit(1))[0];
  if (active) return c.json({ error: "authorization_in_progress", attemptID: active.id, expiresAt: active.expiresAt }, 409);

  const attemptID = crypto.randomUUID();
  const state = randomOAuthValue(32);
  const codeVerifier = randomOAuthValue(64);
  const [stateHash, codeChallenge, encryptedCodeVerifier] = await Promise.all([
    sha256Hex(state),
    sha256Base64Url(codeVerifier),
    encryptGoogleSecret(codeVerifier, uid, "code_verifier", attemptID, c.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY),
  ]);
  const expiresAt = now + ATTEMPT_TTL_MS;
  try {
    await db.insert(googleHealthOauthAttempts).values({
      id: attemptID,
      firebaseUid: uid,
      stateHash,
      encryptedCodeVerifier,
      requestedScopesJSON: JSON.stringify(GOOGLE_HEALTH_SCOPES),
      status: "pending",
      createdAt: now,
      expiresAt,
    });
  } catch {
    const winner = (await db.select({ id: googleHealthOauthAttempts.id })
      .from(googleHealthOauthAttempts).where(and(
        eq(googleHealthOauthAttempts.firebaseUid, uid),
        eq(googleHealthOauthAttempts.status, "pending")
      )).limit(1))[0];
    if (winner) return c.json({ error: "authorization_in_progress" }, 409);
    throw new Error("authorization_attempt_persistence_failed");
  }
  return c.json({
    authorizationURL: googleAuthorizationURL(
      c.env, state, codeChallenge, !connection || connection.status === "reauthorization_required"
        || GOOGLE_HEALTH_SCOPES.some((scope) => !parseScopes(connection.grantedScopesJSON).includes(scope))
    ),
    attemptID,
    expiresAt,
  });
});

googleHealthAuthenticatedRoutes.get("/integrations/google-health", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const row = (await drizzle(c.env.DB).select({
    status: googleHealthConnections.status,
    connectedAt: googleHealthConnections.connectedAt,
    lastSyncAt: googleHealthConnections.lastSyncAt,
    grantedScopesJSON: googleHealthConnections.grantedScopesJSON,
    errorCode: googleHealthConnections.errorCode,
  }).from(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
  if (!row) return c.json(disconnectedStatus());
  const grantedScopes = parseScopes(row.grantedScopesJSON);
  const missingScopes = GOOGLE_HEALTH_SCOPES.filter((scope) => !grantedScopes.includes(scope));
  return c.json({
    status: row.status,
    connectedAt: row.connectedAt,
    lastSyncAt: row.lastSyncAt,
    grantedScopes,
    missingScopes,
    reauthorizationRequired: row.status === "reauthorization_required" || missingScopes.length > 0,
    errorCode: row.errorCode,
  });
});

googleHealthAuthenticatedRoutes.delete("/integrations/google-health", async (c) => {
  const uid = c.get("uid");
  if (!uid) return c.json({ error: "unauthorized" }, 401);
  const deleteImportedData = c.req.query("deleteImportedData") === "true";
  const now = Date.now();
  const db = drizzle(c.env.DB);

  // Disconnect is also an OAuth barrier. Cancel both callbacks that have not
  // started and callbacks that have claimed state but have not persisted a
  // connection yet. The callback's final write is conditioned on this row
  // remaining `claimed`, so a concurrent disconnect cannot reconnect the user.
  await db.update(googleHealthOauthAttempts).set({
    status: "cancelled",
    completedAt: now,
    errorCode: "disconnect_requested",
  }).where(and(
    eq(googleHealthOauthAttempts.firebaseUid, uid),
    inArray(googleHealthOauthAttempts.status, ["pending", "claimed"])
  ));

  const row = (await db.select().from(googleHealthConnections)
    .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
  if (row) {
    // This is the write fence for in-flight syncs. Every observation insert is
    // conditional on this row still being connected, so the barrier must be
    // committed before local deletion begins.
    await db.update(googleHealthConnections).set({
      status: "revocation_pending",
      revocationRequestedAt: now,
      updatedAt: now,
    }).where(eq(googleHealthConnections.firebaseUid, uid));
  }

  // Imported data deletion is independent from credential state. This keeps
  // the privacy control effective for orphaned observations and after a prior
  // disconnect that intentionally retained imported data.
  if (deleteImportedData) {
    await db.delete(healthObservations).where(and(
      eq(healthObservations.firebaseUid, uid),
      eq(healthObservations.provider, "google_health")
    ));
    await db.delete(healthCivilObservations).where(and(
      eq(healthCivilObservations.firebaseUid, uid),
      eq(healthCivilObservations.provider, "google_health")
    ));
  }

  // Page tokens and authoritative-window membership belong to the linked
  // Google health user. They must never survive disconnect/reconnect, where a
  // different Google account could be linked under the same Bite identity.
  await db.delete(googleHealthSyncSeen).where(eq(googleHealthSyncSeen.firebaseUid, uid));
  await db.delete(googleHealthSyncCheckpoints).where(eq(googleHealthSyncCheckpoints.firebaseUid, uid));
  await db.delete(googleHealthDeviceCaches).where(eq(googleHealthDeviceCaches.firebaseUid, uid));
  await deleteGoogleHealthWebhookInbox(c.env.DB, uid);

  if (!row) return c.json({
    status: "disconnected", deletedImportedData: deleteImportedData, googleRevocationConfirmed: true,
  });

  let revoked = false;
  try {
    const refreshToken = await decryptGoogleSecret(
      row.encryptedRefreshToken, uid, "refresh_token", "connection", c.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
    );
    await revokeGoogleToken(refreshToken);
    revoked = true;
  } catch {
    return c.json({
      status: "revocation_pending",
      deletedImportedData: deleteImportedData,
      googleRevocationConfirmed: false,
    }, 202);
  }

  await db.delete(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid));
  return c.json({
    status: "disconnected",
    deletedImportedData: deleteImportedData,
    googleRevocationConfirmed: revoked,
  });
});

googleHealthCallbackRoutes.get("/oauth/google-health/callback", async (c) => {
  let attemptID: string | null = null;
  try {
    validateGoogleOAuthEnvironment(c.env);
    const callbackURL = new URL(c.req.url);
    for (const name of ["state", "code", "error"]) {
      if (callbackURL.searchParams.getAll(name).length > 1) return callbackError("invalid_oauth_callback");
    }
    const state = callbackURL.searchParams.get("state") ?? undefined;
    if (!state) return callbackError("invalid_oauth_state");
    const stateHash = await sha256Hex(state);
    const now = Date.now();
    const db = drizzle(c.env.DB);
    const attempt = (await db.select().from(googleHealthOauthAttempts)
      .where(eq(googleHealthOauthAttempts.stateHash, stateHash)).limit(1))[0];
    if (!attempt || attempt.expiresAt <= now) return callbackError("invalid_oauth_state");
    attemptID = attempt.id;
    if (await hasActiveDeletion(c.env, attempt.firebaseUid)) {
      await finishAttempt(c.env, attempt.id, "cancelled", "account_deletion_in_progress", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    const claimed = await db.update(googleHealthOauthAttempts).set({
      status: "claimed", claimedAt: now,
    }).where(and(
      eq(googleHealthOauthAttempts.id, attempt.id),
      eq(googleHealthOauthAttempts.status, "pending")
    )).returning({ id: googleHealthOauthAttempts.id });
    if (claimed.length === 0) return redirectToApp(c.env, attempt.id, "failed");

    const connectionAtClaim = (await db.select({ status: googleHealthConnections.status })
      .from(googleHealthConnections)
      .where(eq(googleHealthConnections.firebaseUid, attempt.firebaseUid))
      .limit(1))[0];
    if (connectionAtClaim?.status === "revocation_pending") {
      await finishAttempt(c.env, attempt.id, "cancelled", "disconnect_requested", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }

    const oauthError = callbackURL.searchParams.get("error") ?? undefined;
    if (oauthError) {
      const denied = oauthError === "access_denied";
      await finishAttempt(c.env, attempt.id, denied ? "denied" : "failed", denied ? "access_denied" : "google_oauth_error", now);
      return redirectToApp(c.env, attempt.id, denied ? "denied" : "failed");
    }
    const code = callbackURL.searchParams.get("code") ?? undefined;
    if (!code) {
      await finishAttempt(c.env, attempt.id, "failed", "missing_code", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }

    const verifier = await decryptGoogleSecret(
      attempt.encryptedCodeVerifier,
      attempt.firebaseUid,
      "code_verifier",
      attempt.id,
      c.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
    );
    const tokens = await exchangeGoogleAuthorizationCode(c.env, code, verifier);
    const healthUserId = await fetchGoogleHealthIdentity(tokens.accessToken);
    const existingForGoogleUser = (await db.select({ firebaseUid: googleHealthConnections.firebaseUid })
      .from(googleHealthConnections)
      .where(eq(googleHealthConnections.healthUserId, healthUserId)).limit(1))[0];
    if (existingForGoogleUser && existingForGoogleUser.firebaseUid !== attempt.firebaseUid) {
      await finishAttempt(c.env, attempt.id, "failed", "google_account_already_linked", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    const existing = (await db.select().from(googleHealthConnections)
      .where(eq(googleHealthConnections.firebaseUid, attempt.firebaseUid)).limit(1))[0];
    if (existing?.status === "revocation_pending") {
      await finishAttempt(c.env, attempt.id, "cancelled", "disconnect_requested", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    if (existing && existing.healthUserId !== healthUserId) {
      await finishAttempt(c.env, attempt.id, "failed", "disconnect_before_switching_google_account", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    if (!tokens.refreshToken && (!existing || existing.status === "reauthorization_required")) {
      await finishAttempt(c.env, attempt.id, "failed", "missing_refresh_token", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    const [encryptedAccessToken, encryptedRefreshToken] = await Promise.all([
      encryptGoogleSecret(tokens.accessToken, attempt.firebaseUid, "access_token", "connection", c.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY),
      tokens.refreshToken
        ? encryptGoogleSecret(tokens.refreshToken, attempt.firebaseUid, "refresh_token", "connection", c.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY)
        : Promise.resolve(existing!.encryptedRefreshToken),
    ]);
    if (await hasActiveDeletion(c.env, attempt.firebaseUid)) {
      await finishAttempt(c.env, attempt.id, "cancelled", "account_deletion_in_progress", now);
      return redirectToApp(c.env, attempt.id, "failed");
    }
    const grantedScopes = tokens.grantedScopes ?? [...GOOGLE_HEALTH_SCOPES];
    try {
      if (existing) {
        const updated = await db.update(googleHealthConnections).set({
          healthUserId,
          encryptedAccessToken,
          encryptedRefreshToken,
          accessTokenExpiresAt: now + tokens.expiresInSeconds * 1000,
          grantedScopesJSON: JSON.stringify(grantedScopes),
          status: "connected",
          tokenVersion: existing.tokenVersion + 1,
          updatedAt: now,
          lastRefreshAt: now,
          errorCode: null,
          revocationRequestedAt: null,
        }).where(and(
          eq(googleHealthConnections.firebaseUid, attempt.firebaseUid),
          eq(googleHealthConnections.tokenVersion, existing.tokenVersion),
          inArray(googleHealthConnections.status, ["connected", "reauthorization_required"]),
          sql`EXISTS (
            SELECT 1 FROM google_health_oauth_attempts
            WHERE id = ${attempt.id} AND status = 'claimed'
          )`
        )).returning({ firebaseUid: googleHealthConnections.firebaseUid });
        if (updated.length === 0) {
          await finishAttempt(c.env, attempt.id, "cancelled", "connection_state_changed", now);
          return redirectToApp(c.env, attempt.id, "failed");
        }
      } else {
        // INSERT ... SELECT makes the new-connection write conditional on the
        // attempt still being claimed in the same SQLite statement. Together
        // with DELETE cancelling attempts before reading the connection, this
        // closes the no-existing-row disconnect/callback race.
        const inserted = await c.env.DB.prepare(`
          INSERT INTO google_health_connections (
            firebase_uid, health_user_id, encrypted_access_token,
            encrypted_refresh_token, access_token_expires_at,
            granted_scopes_json, status, token_version, connected_at,
            updated_at, last_refresh_at, error_code, revocation_requested_at
          )
          SELECT ?, ?, ?, ?, ?, ?, 'connected', 1, ?, ?, ?, NULL, NULL
          WHERE EXISTS (
            SELECT 1 FROM google_health_oauth_attempts
            WHERE id = ? AND status = 'claimed'
          )
        `).bind(
          attempt.firebaseUid,
          healthUserId,
          encryptedAccessToken,
          encryptedRefreshToken,
          now + tokens.expiresInSeconds * 1000,
          JSON.stringify(grantedScopes),
          now,
          now,
          now,
          attempt.id
        ).run();
        if (inserted.meta.changes === 0) {
          await finishAttempt(c.env, attempt.id, "cancelled", "connection_state_changed", now);
          return redirectToApp(c.env, attempt.id, "failed");
        }
      }
    } catch {
      const collision = (await db.select({ firebaseUid: googleHealthConnections.firebaseUid })
        .from(googleHealthConnections).where(eq(googleHealthConnections.healthUserId, healthUserId)).limit(1))[0];
      if (collision && collision.firebaseUid !== attempt.firebaseUid) {
        await finishAttempt(c.env, attempt.id, "failed", "google_account_already_linked", now);
        return redirectToApp(c.env, attempt.id, "failed");
      }
      throw new Error("connection_persistence_failed");
    }
    await finishAttempt(c.env, attempt.id, "completed", null, now);
    return redirectToApp(c.env, attempt.id, "connected");
  } catch (error) {
    if (attemptID) {
      const code = error instanceof GoogleOAuthError ? error.code : "oauth_callback_failed";
      await finishAttempt(c.env, attemptID, "failed", code, Date.now()).catch(() => undefined);
      return redirectToApp(c.env, attemptID, "failed");
    }
    return callbackError("oauth_callback_failed");
  }
});

export function validateGoogleOAuthEnvironment(env: Env): void {
  if (!env.GOOGLE_HEALTH_CLIENT_ID || !env.GOOGLE_HEALTH_CLIENT_SECRET ||
      !env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY || env.GOOGLE_HEALTH_CLIENT_ID.trim() !== env.GOOGLE_HEALTH_CLIENT_ID ||
      env.GOOGLE_HEALTH_CLIENT_ID.toLowerCase().startsWith("your_")) {
    throw new Error("Google Health OAuth is not configured");
  }
  const redirect = new URL(env.GOOGLE_HEALTH_REDIRECT_URI);
  if (redirect.protocol !== "https:" || redirect.username || redirect.password || redirect.port ||
      redirect.pathname !== "/oauth/google-health/callback" || redirect.search || redirect.hash ||
      redirect.hostname.toLowerCase().includes("your_") || redirect.hostname.endsWith(".invalid")) {
    throw new Error("GOOGLE_HEALTH_REDIRECT_URI must be an exact HTTPS callback URL");
  }
  const appCallback = new URL(env.GOOGLE_HEALTH_APP_CALLBACK_URL);
  if (appCallback.protocol !== "com.giannicolafrancesco.bite.oauth:" ||
      appCallback.hostname !== "google-health" || appCallback.pathname !== "" ||
      appCallback.username || appCallback.password || appCallback.port || appCallback.search || appCallback.hash) {
    throw new Error("GOOGLE_HEALTH_APP_CALLBACK_URL must be a fixed custom-scheme google-health URL");
  }
}

function callbackError(code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status: 400,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function redirectToApp(env: Env, attemptID: string, outcome: "connected" | "denied" | "failed"): Response {
  const url = new URL(env.GOOGLE_HEALTH_APP_CALLBACK_URL);
  url.searchParams.set("attempt_id", attemptID);
  url.searchParams.set("outcome", outcome);
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function finishAttempt(
  env: Env,
  id: string,
  status: string,
  errorCode: string | null,
  completedAt: number
): Promise<void> {
  await drizzle(env.DB).update(googleHealthOauthAttempts).set({ status, errorCode, completedAt })
    .where(eq(googleHealthOauthAttempts.id, id));
}

function parseScopes(raw: string): string[] {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function disconnectedStatus() {
  return {
    status: "disconnected",
    connectedAt: null,
    lastSyncAt: null,
    grantedScopes: [] as string[],
    missingScopes: [...GOOGLE_HEALTH_SCOPES],
    reauthorizationRequired: false,
    errorCode: null,
  };
}

async function deleteGoogleHealthWebhookInbox(database: D1Database, uid: string): Promise<void> {
  try {
    await database.prepare("DELETE FROM google_health_webhook_inbox WHERE firebase_uid = ?1").bind(uid).run();
  } catch (error) {
    // Allows the documented migration-before-code rolling deployment and
    // legacy isolated route tests; all other persistence failures fail closed.
    if (!String(error).includes("no such table: google_health_webhook_inbox")) throw error;
  }
}

export async function cleanupExpiredGoogleHealthOauthAttempts(env: Env, now = Date.now()): Promise<void> {
  await drizzle(env.DB).delete(googleHealthOauthAttempts)
    .where(lt(googleHealthOauthAttempts.expiresAt, now - ATTEMPT_RETENTION_MS));
}

/** Best-effort bounded retry for revocations that previously hit Google/network errors. */
export async function retryPendingGoogleHealthRevocations(env: Env): Promise<void> {
  const db = drizzle(env.DB);
  const pending = await db.select({
    firebaseUid: googleHealthConnections.firebaseUid,
    encryptedRefreshToken: googleHealthConnections.encryptedRefreshToken,
  }).from(googleHealthConnections)
    .where(eq(googleHealthConnections.status, "revocation_pending"))
    .limit(50);
  for (const row of pending) {
    try {
      const refreshToken = await decryptGoogleSecret(
        row.encryptedRefreshToken,
        row.firebaseUid,
        "refresh_token",
        "connection",
        env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
      );
      await revokeGoogleToken(refreshToken);
      await db.delete(googleHealthConnections).where(and(
        eq(googleHealthConnections.firebaseUid, row.firebaseUid),
        eq(googleHealthConnections.status, "revocation_pending")
      ));
    } catch {
      // Keep the encrypted credential inaccessible and retry on the next cron.
    }
  }
}
