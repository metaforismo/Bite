# Bite — environment setup

The repository contains credential-free CI gates. Production still requires
Apple, Firebase, Google and Cloudflare provisioning that must not be committed.

## 1. Install a simulator runtime matching Xcode

Install an iOS 26+ runtime compatible with the selected Xcode release.

- Open Xcode → **Settings → Components**.
- Search "iOS 26.4" → **Get**.
- Wait ~10 minutes for the multi-GB download to finish.

Confirm with:

```bash
xcrun simctl list runtimes | grep 26.4
```

You should see something like `iOS 26.4 (26.4 - 23E…) - …`.

## 2. Verify the BiteWidgets extension target

The `BiteWidgets` extension target is committed. Verify its App Group matches
the main app provisioning profile before an archive build.

Verify from CLI:

```bash
xcodebuild -project Bite.xcodeproj -target BiteWidgets -sdk iphonesimulator build CODE_SIGNING_ALLOWED=NO
```

## 3. Set the production API base URL

`Bite/Services/Coach/BiteAPIConfig.swift` reads `BITE_API_BASE_URL` from
`Info.plist`. Default in source is `http://localhost:8787` (local Wrangler dev).

For TestFlight/Release:

- Xcode → select Bite target → **Info** tab.
- Edit the `BITE_API_BASE_URL` row → set to your deployed Worker URL,
  e.g. `https://bite-worker.<your-account>.workers.dev`.
- Or use a per-scheme `.xcconfig` so Debug stays on localhost and
  Release/TestFlight points at production.

## 4. Worker provisioning

Backend resources are listed in `worker/wrangler.toml`. First-time setup:

```bash
cd worker
npm ci
npx wrangler login
npx wrangler d1 create bite_db                           # paste the id into wrangler.toml
npx wrangler vectorize create bite-memories --dimensions=1536 --metric=cosine
npx wrangler vectorize create bite-files    --dimensions=1536 --metric=cosine
npx wrangler r2 bucket create bite-files
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put FIREBASE_PROJECT_ID
npx wrangler secret put FIREBASE_CLIENT_EMAIL
npx wrangler secret put FIREBASE_PRIVATE_KEY              # paste the multi-line PEM
npx wrangler secret put FILE_ENCRYPTION_MASTER_KEY        # 32-byte hex
npx wrangler secret put GOOGLE_HEALTH_CLIENT_SECRET
npx wrangler secret put GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY # separate 32-byte hex
npx wrangler secret put PRIVACY_SUBJECT_HMAC_KEY            # independent random 32+ character secret
npx wrangler secret put ABUSE_HMAC_KEY                      # independent random 32+ character secret
npm run db:migrate:remote
npm run deploy
```

Google Health also requires a Web application OAuth client, exact production
HTTPS callback, and the non-secret `GOOGLE_HEALTH_*` variables documented in
[`docs/google-health-oauth-setup.md`](docs/google-health-oauth-setup.md).

Keep the non-secret `FILE_ENCRYPTION_KEY_ID` in `worker/wrangler.toml`. Before
rotating the master key, follow the previous-key migration procedure in
`worker/README.md`; changing the secret alone would make retained files
unreadable.

For local dev:

```bash
npm run dev   # starts on :8787 — matches the iOS Info.plist default
```

## 5. Firebase iOS SDK

In Xcode: **File → Add Package Dependencies…** →
`https://github.com/firebase/firebase-ios-sdk`. `FirebaseAuth` is already
linked and pinned by `Package.resolved`. Drop your environment's
`GoogleService-Info.plist` into the `Bite/` group (keep it out of the widget
extension target and out of source control).

Provision the App ID and signing profile with **Sign in with Apple**. Bite
fails closed when Firebase configuration is missing; there is no unsigned
development login fallback.

## 6. Release verification

Run the credential-free source gate with:

```bash
scripts/release-preflight.sh repository
```

Before deployment, follow [`docs/release-runbook.md`](docs/release-runbook.md).
Its production validator requires protected environment values and the Firebase
plist path, while PR CI intentionally requires no credentials.
