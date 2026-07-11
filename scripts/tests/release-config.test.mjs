import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = resolve(import.meta.dirname, "../validate-release-config.mjs");
const run = (mode, env = {}) => spawnSync(process.execPath, [script, mode], {
  encoding: "utf8",
  env: { ...process.env, ...env },
});

test("the committed repository is intentionally non-deployable and contains no inline secrets", () => {
  const result = run("repository");
  assert.equal(result.status, 0, result.stderr);
});

test("production mode fails closed when protected configuration is absent", () => {
  const result = run("production");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BITE_RELEASE_API_BASE_URL is missing/);
  assert.match(result.stderr, /BITE_FIREBASE_IOS_CONFIG_PATH/);
});

test("production mode accepts a complete, structurally valid protected configuration", () => {
  const directory = mkdtempSync(join(tmpdir(), "bite-release-config-"));
  const firebaseConfig = join(directory, "GoogleService-Info.plist");
  writeFileSync(firebaseConfig, "test fixture");
  const result = run("production", {
    BITE_RELEASE_API_BASE_URL: "https://api.bite.test",
    D1_DATABASE_ID: "11111111-2222-3333-4444-555555555555",
    GOOGLE_HEALTH_CLIENT_ID: "client.apps.googleusercontent.com",
    GOOGLE_HEALTH_REDIRECT_URI: "https://api.bite.test/oauth/google-health/callback",
    OPENROUTER_API_KEY: "test-openrouter-secret",
    FIREBASE_PROJECT_ID: "bite-production",
    FIREBASE_CLIENT_EMAIL: "firebase@bite-production.iam.gserviceaccount.com",
    FIREBASE_PRIVATE_KEY: "test-private-key-material",
    FILE_ENCRYPTION_MASTER_KEY: "a".repeat(64),
    GOOGLE_HEALTH_CLIENT_SECRET: "test-google-client-secret",
    GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY: "b".repeat(64),
    PRIVACY_SUBJECT_HMAC_KEY: "c".repeat(32),
    ABUSE_HMAC_KEY: "d".repeat(32),
    ABUSE_RATE_LIMIT_ENABLED: "true",
    BITE_FIREBASE_IOS_CONFIG_PATH: firebaseConfig,
  });
  assert.equal(result.status, 0, result.stderr);
});

test("production mode rejects a disabled limiter and a weak abuse HMAC key", () => {
  const result = run("production", {
    ABUSE_HMAC_KEY: "too-short",
    ABUSE_RATE_LIMIT_ENABLED: "false",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ABUSE_HMAC_KEY must contain at least 32 characters/);
  assert.match(result.stderr, /ABUSE_RATE_LIMIT_ENABLED must be exactly true/);
});
