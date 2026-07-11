import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/**
 * Vitest configuration that runs tests inside the Workers runtime so they
 * see real bindings (DB, FILES, VECTOR_INDEX_*) plus our env vars/secrets.
 *
 * Secrets (FIREBASE_*, OPENROUTER_API_KEY, FILE_ENCRYPTION_MASTER_KEY) are
 * not normally available in tests — the auth middleware uses the
 * `__setTestVerifier` hook so tests don't need real Firebase credentials.
 */
export default defineConfig({
  test: {
    globals: true,
    // Node-only filesystem/security contract tests live under scripts/ and run
    // via `npm run science:verify`; never load them into workerd.
    include: ["tests/**/*.test.ts"],
    // Workerd shares the local D1/WAL runtime across this project. Parallel
    // file startup has produced nondeterministic SQLITE_IOERR_SHMSIZE and
    // native SIGSEGV failures under constrained CI/local disks even after all
    // assertions pass. Serialize files; individual tests still exercise the
    // real Workers runtime and bindings.
    fileParallelism: false,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.toml" },
      miniflare: {
        // Provide non-empty strings for required secrets so the worker can
        // boot in test mode. These values are NEVER used because the
        // Firebase verifier is stubbed in tests.
        bindings: {
          OPENROUTER_API_KEY: "test-openrouter-key",
          FIREBASE_PROJECT_ID: "bite-test",
          FIREBASE_CLIENT_EMAIL: "test@bite-test.iam.gserviceaccount.com",
          FIREBASE_PRIVATE_KEY: "test-private-key",
          // 32 zero bytes hex-encoded (64 chars).
          FILE_ENCRYPTION_MASTER_KEY:
            "0000000000000000000000000000000000000000000000000000000000000000",
          GOOGLE_HEALTH_CLIENT_SECRET: "test-google-health-client-secret",
          GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY:
            "1111111111111111111111111111111111111111111111111111111111111111",
          PRIVACY_SUBJECT_HMAC_KEY:
            "test-privacy-subject-hmac-key-32-bytes-minimum",
          ABUSE_HMAC_KEY:
            "test-abuse-hmac-key-independent-32-bytes-minimum",
          GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION:
            "Bearer test-google-health-webhook-secret",
        },
      },
    }),
  ],
});
