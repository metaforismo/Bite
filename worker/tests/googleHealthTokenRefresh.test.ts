import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { googleHealthConnections } from "../src/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { decryptGoogleSecret, encryptGoogleSecret } from "../src/oauth/google-health-crypto";
import { __setGoogleHealthFetchForTests, GOOGLE_HEALTH_SCOPES } from "../src/oauth/google-health-client";
import { getValidGoogleAccessToken, GoogleConnectionUnavailableError } from "../src/oauth/google-health-token-store";

const uid = "google-refresh-user";
const key = "11".repeat(32);

beforeAll(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.exec("CREATE TABLE IF NOT EXISTS users (firebase_uid text PRIMARY KEY NOT NULL, email text, display_name text, created_at integer NOT NULL, profile_json text, profile_updated_at integer);");
  await db.exec("CREATE TABLE IF NOT EXISTS google_health_connections (firebase_uid text PRIMARY KEY NOT NULL, health_user_id text NOT NULL UNIQUE, encrypted_access_token text NOT NULL, encrypted_refresh_token text NOT NULL, access_token_expires_at integer NOT NULL, granted_scopes_json text NOT NULL, status text NOT NULL, token_version integer DEFAULT 1 NOT NULL, connected_at integer NOT NULL, updated_at integer NOT NULL, last_refresh_at integer, last_sync_at integer, error_code text, revocation_requested_at integer);");
});

afterEach(async () => {
  __setGoogleHealthFetchForTests(null);
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("DELETE FROM google_health_connections").run();
  await db.prepare("DELETE FROM users").run();
});

async function insertConnection(status = "connected", scopes = [GOOGLE_HEALTH_SCOPES[2]]) {
  const db = drizzle((env as unknown as { DB: D1Database }).DB);
  await (env as unknown as { DB: D1Database }).DB.prepare("INSERT INTO users(firebase_uid, created_at) VALUES(?, ?)").bind(uid, Date.now()).run();
  await db.insert(googleHealthConnections).values({
    firebaseUid: uid,
    healthUserId: "health-refresh-user",
    encryptedAccessToken: await encryptGoogleSecret("expired-access", uid, "access_token", "connection", key),
    encryptedRefreshToken: await encryptGoogleSecret("refresh-0", uid, "refresh_token", "connection", key),
    accessTokenExpiresAt: 1,
    grantedScopesJSON: JSON.stringify(scopes),
    status,
    tokenVersion: 1,
    connectedAt: 1,
    updatedAt: 1,
  });
}

describe("Google Health token refresh", () => {
  it("inherits prior partial scopes when refresh response omits scope", async () => {
    await insertConnection();
    __setGoogleHealthFetchForTests((async () => Response.json({
      access_token: "fresh-access",
      refresh_token: "refresh-1",
      expires_in: 3600,
      token_type: "Bearer",
    })) as typeof fetch);
    expect(await getValidGoogleAccessToken(env as any, uid, 10_000)).toBe("fresh-access");
    const row = (await drizzle((env as any).DB).select().from(googleHealthConnections)
      .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
    expect(JSON.parse(row.grantedScopesJSON)).toEqual([GOOGLE_HEALTH_SCOPES[2]]);
    expect(await decryptGoogleSecret(row.encryptedRefreshToken, uid, "refresh_token", "connection", key)).toBe("refresh-1");
  });

  it("marks a genuine invalid_grant as requiring reauthorization", async () => {
    await insertConnection();
    __setGoogleHealthFetchForTests((async () => Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch);
    await expect(getValidGoogleAccessToken(env as any, uid, 10_000)).rejects.toMatchObject({ code: "reauthorization_required" } satisfies Partial<GoogleConnectionUnavailableError>);
    const row = (await drizzle((env as any).DB).select({ status: googleHealthConnections.status })
      .from(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
    expect(row.status).toBe("reauthorization_required");
  });

  it("does not overwrite revocation_pending when invalid_grant races disconnect", async () => {
    await insertConnection();
    let signalFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { signalFetchStarted = resolve; });
    let resolveFetch!: (response: Response) => void;
    __setGoogleHealthFetchForTests((async () => {
      signalFetchStarted();
      return await new Promise<Response>((resolve) => { resolveFetch = resolve; });
    }) as typeof fetch);

    const refresh = getValidGoogleAccessToken(env as any, uid, 10_000);
    await fetchStarted;
    await drizzle((env as any).DB).update(googleHealthConnections).set({
      status: "revocation_pending",
      revocationRequestedAt: 10_001,
      updatedAt: 10_001,
    }).where(eq(googleHealthConnections.firebaseUid, uid));
    resolveFetch(Response.json({ error: "invalid_grant" }, { status: 400 }));

    await expect(refresh).rejects.toMatchObject({ code: "not_connected" } satisfies Partial<GoogleConnectionUnavailableError>);
    const row = (await drizzle((env as any).DB).select({ status: googleHealthConnections.status })
      .from(googleHealthConnections).where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
    expect(row.status).toBe("revocation_pending");
  });

  it("serializes concurrent refreshes with tokenVersion compare-and-swap", async () => {
    await insertConnection();
    let calls = 0;
    __setGoogleHealthFetchForTests((async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, calls === 1 ? 5 : 0));
      return Response.json({
        access_token: `fresh-${calls}`,
        refresh_token: `refresh-${calls}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    }) as typeof fetch);
    const results = await Promise.all([
      getValidGoogleAccessToken(env as any, uid, 10_000),
      getValidGoogleAccessToken(env as any, uid, 10_000),
    ]);
    expect(new Set(results).size).toBe(1);
    const row = (await drizzle((env as any).DB).select().from(googleHealthConnections)
      .where(eq(googleHealthConnections.firebaseUid, uid)).limit(1))[0];
    expect(row.tokenVersion).toBe(2);
    expect(await decryptGoogleSecret(row.encryptedAccessToken, uid, "access_token", "connection", key)).toBe(results[0]);
  });
});
