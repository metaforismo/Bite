import type { MiddlewareHandler } from "hono";
import type { AppBindings, Env } from "../types";
import { logOperationalError } from "../observability";

/**
 * Firebase JWT verification middleware.
 *
 * NOTE: `firebase-admin` requires Node compat in Cloudflare Workers — make
 * sure `compatibility_flags = ["nodejs_compat"]` is set in `wrangler.toml`.
 *
 * The admin SDK is initialized lazily on first request (per isolate) and
 * cached on `globalThis` so subsequent requests reuse the same `App`. We
 * import the admin modules dynamically to avoid forcing the cold-start cost
 * for unauthenticated routes.
 */

interface CachedAdmin {
  // Opaque handle returned by initializeApp; we only re-use it via getAuth().
  app: unknown;
  // Function to verify an ID token. Returns the decoded token claims.
  verifyIdToken: (idToken: string) => Promise<DecodedIdToken>;
  revokeRefreshTokens: (uid: string) => Promise<void>;
  deleteUser: (uid: string) => Promise<void>;
}

interface DecodedIdToken {
  uid: string;
  email?: string;
  auth_time?: number;
  firebase?: { sign_in_provider?: string };
  [key: string]: unknown;
}

declare global {
  // eslint-disable-next-line no-var
  var __biteFirebaseAdmin: CachedAdmin | undefined;
}

async function getAdmin(env: Env): Promise<CachedAdmin> {
  if (globalThis.__biteFirebaseAdmin) return globalThis.__biteFirebaseAdmin;

  // Dynamic imports — `firebase-admin` is heavy and Node-flavored.
  const appMod = await import("firebase-admin/app");
  const authMod = await import("firebase-admin/auth");

  // Firebase secrets store the private key with literal "\n" sequences when
  // injected via `wrangler secret put` from a single-line value. Normalize.
  const privateKey = env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n");

  let app: unknown;
  const existing = appMod.getApps();
  if (existing.length > 0) {
    app = existing[0];
  } else {
    app = appMod.initializeApp({
      credential: appMod.cert({
        projectId: env.FIREBASE_PROJECT_ID,
        clientEmail: env.FIREBASE_CLIENT_EMAIL,
        privateKey,
      }),
    });
  }

  const auth = authMod.getAuth(app as Parameters<typeof authMod.getAuth>[0]);

  const cached: CachedAdmin = {
    app,
    verifyIdToken: async (idToken: string) => {
      // Revocation checking prevents a previously revoked session from
      // recreating account data after an erasure request.
      const decoded = await auth.verifyIdToken(idToken, true);
      return decoded as DecodedIdToken;
    },
    revokeRefreshTokens: (uid: string) => auth.revokeRefreshTokens(uid),
    deleteUser: (uid: string) => auth.deleteUser(uid),
  };
  globalThis.__biteFirebaseAdmin = cached;
  return cached;
}

/**
 * Hook for tests to inject a fake verifier without touching firebase-admin.
 * When set, `firebaseAuth()` will use this in place of the cached admin.
 */
let testVerifier: ((idToken: string) => Promise<DecodedIdToken>) | null = null;
let testIdentityDeletion:
  | ((uid: string) => Promise<void>)
  | null = null;
export function __setTestVerifier(
  fn: ((idToken: string) => Promise<DecodedIdToken>) | null
): void {
  testVerifier = fn;
}

export function __setTestIdentityDeletion(
  fn: ((uid: string) => Promise<void>) | null
): void {
  testIdentityDeletion = fn;
}

/** Firebase is the final deletion stage. Revoking refresh tokens first keeps
 * the operation safe if identity deletion itself must be retried. */
export async function deleteFirebaseIdentity(env: Env, uid: string): Promise<void> {
  if (testIdentityDeletion) return testIdentityDeletion(uid);
  const admin = await getAdmin(env);
  await admin.revokeRefreshTokens(uid);
  await admin.deleteUser(uid);
}

export function firebaseAuth(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    // Hono's `c.req.header()` is case-insensitive.
    const authHeader = c.req.header("authorization");
    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const idToken = authHeader.slice("bearer ".length).trim();
    if (!idToken) {
      return c.json({ error: "unauthorized" }, 401);
    }

    let decoded: DecodedIdToken;
    try {
      const verify = testVerifier ?? (await getAdmin(c.env)).verifyIdToken;
      decoded = await verify(idToken);
    } catch (err) {
      logOperationalError("warn", "auth_token_rejected", { requestId: c.get("requestId") }, err);
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("uid", decoded.uid);
    c.set("email", decoded.email);
    c.set("authTime", decoded.auth_time);
    c.set("authProvider", decoded.firebase?.sign_in_provider);
    await next();
  };
}
