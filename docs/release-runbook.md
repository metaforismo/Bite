# Release verification runbook

This runbook separates source verification from credentialed deployment. A green pull request proves that the repository builds, tests, migrates from both supported D1 starting states and produces a valid Worker bundle. It does **not** prove that production credentials, vendor consoles, physical sensors or deployed infrastructure work.

## Automated pull-request gates

The `Worker` workflow runs TypeScript checking, the complete Workers-runtime test suite, fresh and adopted D1 migration checks, a Wrangler deploy dry-run, high/critical dependency audit and committed-config validation.
It also runs a source-level science-claim lint, asserts that wearable Healthspan and Recovery outputs remain fail-closed, and validates the privacy-safe Fitbit acceptance-record template.

The `iOS` workflow uses the latest stable Xcode, builds all products for testing, runs `BiteTests`, runs deterministic XCUITest journeys for primary navigation and Google Health settings at accessibility XXXL, and performs a Release simulator build with code signing disabled. The UI journeys use a Debug-only, disconnected local connection state: they verify real views, navigation and accessibility without creating credentials, health observations or backend sessions. Live Google OAuth, Fitbit data import, HealthKit consent and physical-device behavior remain separate credentialed release gates.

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

Copy `docs/acceptance/fitbit-physical.template.json` into the protected release record (not the public repository), complete it only with real staging results, then validate it:

```bash
cd worker
BITE_RELEASE_COMMIT_SHA="$(git rev-parse HEAD)" npm run device:verify -- /protected/release-records/fitbit-physical.json
```

Every check must be `passed`; no simulated/mock result can satisfy the validator. Each check requires its own evidence artifact with unique content; reused IDs, copied identical files and hardlinks cannot attest multiple checks. Each `evidenceIds` entry points to an artifact declared with relative path, byte size, capture time and SHA-256. Validation binds the record to `BITE_RELEASE_COMMIT_SHA`, rejects symlinks/path escapes, reads the artifact from the protected record directory and verifies its size/digest, so a self-reported checkbox or dangling evidence name cannot pass. Redact account IDs, Google health user IDs, source/record IDs, serial/MAC addresses, OAuth codes and tokens. Every artifact, including screenshots, is scanned for credential-shaped byte sequences; the operator must still inspect screenshots and every artifact before retention.

On a supported iPhone with an Apple Health dataset and the intended Fitbit/Google source:

1. Grant only a subset of Health permissions and confirm denied/missing metrics remain explicit rather than becoming zero.
2. Import sleep stages, heart rate, HRV, steps, workout and body observations; verify source, captured time, civil date, timezone and freshness in the UI/API.
3. Correct/delete source data and confirm the next sync converges without duplicates.
4. Exercise background/foreground transitions, offline launch, expired Firebase token, expired Google token and interrupted sync recovery.
5. Confirm Healthspan Trend shows eligibility/coverage and never labels wearable estimates as biological age or pace of aging.
6. Run VoiceOver, Dynamic Type XXXL, Reduce Motion, dark mode and high-contrast checks on Today, Biology, Coach, export and deletion flows.

The Fitbit gate requires the user's wearable to sync through Fitbit/Google first; Bite does not pair with it over Bluetooth. An installed app, allowlisted staging account, deployed HTTPS Worker, configured Google Cloud project and granted minimum scopes are prerequisites. Google OAuth verification and any applicable recurring CASA assessment are release gates. Repository CI cannot certify them.

## Scientific release claim gate

The automated lint blocks a narrow set of affirmative wearable aging, longevity, diagnosis and numerical Recovery claims and verifies the current null-output contracts. It is a regression guard, not clinical validation or regulatory review. Release review must additionally confirm:

- Phenotypic Age is shown only for one dated panel containing the nine Levine inputs in required units; it is a mortality-risk model estimate, not a diagnosis.
- Healthspan Trend remains source-attributed, domain-only eligibility and robust within-person comparison. Its data-quality value is not clinical confidence.
- Pace of aging remains unavailable. DunedinPACE cannot be recreated from Apple Health, Fitbit, onboarding or nutrition data.
- Recovery remains unavailable as a score until a versioned formula has prospective validation for the intended population and documented exclusions.
- Coach/UI copy does not imply that direction or correlation proves causation, treatment, disease prediction, longer life or slower aging.

## Release decision

A release is ready only when all automated checks are green and every staging/device item above has dated evidence and an owner. Record known moderate dependency advisories separately; never weaken the high/critical audit gate to make CI green.
