# Release verification runbook

This runbook separates source verification from credentialed deployment. A green pull request proves that the repository builds, tests, migrates from both supported D1 starting states and produces a valid Worker bundle. It does **not** prove that production credentials, vendor consoles, physical sensors or deployed infrastructure work.

## Automated pull-request gates

The `Worker` workflow runs TypeScript checking, the complete Workers-runtime test suite, fresh and adopted D1 migration checks, a Wrangler deploy dry-run, high/critical dependency audit and committed-config validation.

The `iOS` workflow uses the latest stable Xcode, builds all products for testing, runs `BiteTests`, and performs a Release simulator build with code signing disabled. UI tests are intentionally outside the credential-free PR gate because authentication and HealthKit consent require a provisioned test account and simulator state.

Run the same source gates locally:

```bash
scripts/release-preflight.sh repository
```

## Protected production preflight

Run this only in the protected release environment. Supply values through the environment or secret manager; never commit or paste them into CI logs.

```bash
export BITE_RELEASE_API_BASE_URL="https://..."
export D1_DATABASE_ID="..."
export GOOGLE_HEALTH_CLIENT_ID="...apps.googleusercontent.com"
export GOOGLE_HEALTH_REDIRECT_URI="https://.../oauth/google-health/callback"
export BITE_FIREBASE_IOS_CONFIG_PATH="/protected/GoogleService-Info.plist"
# Also load the nine secret values documented in SETUP.md.
scripts/release-preflight.sh production
```

The validator checks HTTPS/callback shape, required secrets, key lengths, Firebase configuration presence, and prevents placeholder values. Production also requires `ABUSE_HMAC_KEY` with at least 32 characters and `ABUSE_RATE_LIMIT_ENABLED=true`; it cannot silently ship with the public API limiter disabled. The validator never prints secret contents.

## Credentialed staging gate

Complete these steps in order and retain command output or screenshots in the release record:

1. Apply D1 migrations remotely and confirm the remote migration ledger includes every file in `worker/migrations/`.
2. Deploy the Worker by immutable commit SHA. Check `/health`, then make one authenticated API request; a health endpoint alone is insufficient.
3. Complete Google OAuth on a staging account, force one token refresh, run an incremental sync, disconnect, and confirm revocation/deletion state.
4. Upload and download one encrypted lab file; verify a wrong user cannot access it.
5. Create a cloud privacy export, verify every entry checksum, then exercise account deletion on a disposable account across D1, R2, Vectorize and Firebase.
6. Build an archive-signed iOS Release with the production API URL and protected Firebase plist. Confirm no localhost or placeholder string is present in the built app configuration.

## Physical-device acceptance gate

On a supported iPhone with an Apple Health dataset and the intended Fitbit/Google source:

1. Grant only a subset of Health permissions and confirm denied/missing metrics remain explicit rather than becoming zero.
2. Import sleep stages, heart rate, HRV, steps, workout and body observations; verify source, captured time, civil date, timezone and freshness in the UI/API.
3. Correct/delete source data and confirm the next sync converges without duplicates.
4. Exercise background/foreground transitions, offline launch, expired Firebase token, expired Google token and interrupted sync recovery.
5. Confirm Healthspan Trend shows eligibility/coverage and never labels wearable estimates as biological age or pace of aging.
6. Run VoiceOver, Dynamic Type XXXL, Reduce Motion, dark mode and high-contrast checks on Today, Biology, Coach, export and deletion flows.

## Release decision

A release is ready only when all automated checks are green and every staging/device item above has dated evidence and an owner. Record known moderate dependency advisories separately; never weaken the high/critical audit gate to make CI green.
