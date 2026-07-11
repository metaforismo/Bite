#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const mode = process.argv[2] ?? "repository";
const root = resolve(import.meta.dirname, "..");
const errors = [];
const fail = (message) => errors.push(message);
const isPlaceholder = (value) => !value || /YOUR_|CHANGEME|example\.com|localhost|^<.*>$/.test(value);
const validHttps = (value) => {
  try { return new URL(value).protocol === "https:"; } catch { return false; }
};

if (!new Set(["repository", "production"]).has(mode)) {
  console.error("Usage: validate-release-config.mjs repository|production");
  process.exit(2);
}

const wrangler = readFileSync(resolve(root, "worker/wrangler.toml"), "utf8");
const project = readFileSync(resolve(root, "Bite.xcodeproj/project.pbxproj"), "utf8");

if (mode === "repository") {
  const forbiddenSecretAssignments = [
    "OPENROUTER_API_KEY", "FIREBASE_PRIVATE_KEY", "GOOGLE_HEALTH_CLIENT_SECRET",
    "GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY", "FILE_ENCRYPTION_MASTER_KEY", "PRIVACY_SUBJECT_HMAC_KEY",
    "ABUSE_HMAC_KEY",
  ];
  for (const name of forbiddenSecretAssignments) {
    if (new RegExp(`^\\s*${name}\\s*=`, "m").test(wrangler)) {
      fail(`${name} must be a Wrangler secret, not a committed variable`);
    }
  }
  if (!/database_id\s*=\s*"YOUR_D1_ID_HERE"/.test(wrangler)) {
    fail("The public template must retain the non-deployable D1 placeholder");
  }
  if (!/GOOGLE_HEALTH_CLIENT_ID\s*=\s*"YOUR_GOOGLE_HEALTH_WEB_CLIENT_ID"/.test(wrangler)) {
    fail("The public template must retain the Google client placeholder");
  }
  if (!/BITE_API_BASE_URL\s*=\s*"";/.test(project)) {
    fail("Release must fail closed with an empty API base URL in committed project settings");
  }
  if (!/BITE_API_BASE_URL\s*=\s*"http:\/\/localhost:8787";/.test(project)) {
    fail("Debug must target the explicit local Worker endpoint");
  }
} else {
  const required = [
    "BITE_RELEASE_API_BASE_URL", "D1_DATABASE_ID", "GOOGLE_HEALTH_CLIENT_ID",
    "GOOGLE_HEALTH_REDIRECT_URI", "OPENROUTER_API_KEY", "FIREBASE_PROJECT_ID",
    "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY", "FILE_ENCRYPTION_MASTER_KEY",
    "GOOGLE_HEALTH_CLIENT_SECRET", "GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY", "PRIVACY_SUBJECT_HMAC_KEY",
    "ABUSE_HMAC_KEY", "ABUSE_RATE_LIMIT_ENABLED",
  ];
  for (const name of required) {
    if (isPlaceholder(process.env[name])) fail(`${name} is missing or still a placeholder`);
  }
  for (const name of ["BITE_RELEASE_API_BASE_URL", "GOOGLE_HEALTH_REDIRECT_URI"]) {
    if (process.env[name] && !validHttps(process.env[name])) fail(`${name} must be an HTTPS URL`);
  }
  const callback = process.env.GOOGLE_HEALTH_REDIRECT_URI;
  if (callback && !callback.endsWith("/oauth/google-health/callback")) {
    fail("GOOGLE_HEALTH_REDIRECT_URI must end with /oauth/google-health/callback");
  }
  const firebaseConfig = process.env.BITE_FIREBASE_IOS_CONFIG_PATH;
  if (!firebaseConfig || !existsSync(firebaseConfig)) {
    fail("BITE_FIREBASE_IOS_CONFIG_PATH must reference the protected GoogleService-Info.plist");
  }
  if (process.env.FILE_ENCRYPTION_MASTER_KEY && !/^[0-9a-fA-F]{64}$/.test(process.env.FILE_ENCRYPTION_MASTER_KEY)) {
    fail("FILE_ENCRYPTION_MASTER_KEY must be exactly 32 bytes encoded as 64 hex characters");
  }
  if (process.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY && !/^[0-9a-fA-F]{64}$/.test(process.env.GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY)) {
    fail("GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY must be exactly 32 bytes encoded as 64 hex characters");
  }
  if (process.env.PRIVACY_SUBJECT_HMAC_KEY && process.env.PRIVACY_SUBJECT_HMAC_KEY.length < 32) {
    fail("PRIVACY_SUBJECT_HMAC_KEY must contain at least 32 characters");
  }
  if (process.env.ABUSE_HMAC_KEY && process.env.ABUSE_HMAC_KEY.length < 32) {
    fail("ABUSE_HMAC_KEY must contain at least 32 characters");
  }
  if (process.env.ABUSE_RATE_LIMIT_ENABLED !== "true") {
    fail("ABUSE_RATE_LIMIT_ENABLED must be exactly true in production");
  }
}

if (errors.length) {
  console.error(`Release configuration validation failed (${mode}):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`Release configuration validation passed (${mode}).`);
