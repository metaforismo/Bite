# Google Health OAuth setup and acceptance

Bite uses the Google Health API v4 Web Server OAuth model. The iOS app opens
Google in `ASWebAuthenticationSession`, but the Worker owns the client secret,
one-time state, PKCE verifier, code exchange, refresh token, identity mapping,
and revocation. No Google OAuth token or authorization code is returned to the
app callback.

Official references:

- [Google Health setup](https://developers.google.com/health/setup)
- [Google Health scopes](https://developers.google.com/health/scopes)
- [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server)
- [Google Health app verification](https://developers.google.com/health/app-verification)
- [Google Health data policy](https://developers.google.com/health/policies/health-api-developer-user-data-policy)

## Cloud project

1. Enable Google Health API in the production Google Cloud project.
2. Configure the OAuth consent screen, privacy policy, support contact, and
   authorized test users.
3. Create a **Web application** OAuth client. Do not put its secret in Xcode.
4. Register exactly:

   `https://<production-worker-domain>/oauth/google-health/callback`

   Scheme, host, path, case, port, and trailing slash must match the Worker
   configuration. Production must use a stable HTTPS custom domain.
5. Request only these read scopes for the current visible product:

   - `googlehealth.activity_and_fitness.readonly`
   - `googlehealth.health_metrics_and_measurements.readonly`
   - `googlehealth.sleep.readonly`
   - `googlehealth.settings.readonly` (paired-device inventory only)

The Worker records the scopes actually granted. Partial consent stays partial;
it is never silently upgraded in Bite's database.

## Worker configuration

Set non-secret variables in `wrangler.toml` or the deployment environment:

```toml
ALLOWED_ORIGINS = "https://app.example.com"
GOOGLE_HEALTH_CLIENT_ID = "<web-client-id>.apps.googleusercontent.com"
GOOGLE_HEALTH_REDIRECT_URI = "https://api.example.com/oauth/google-health/callback"
GOOGLE_HEALTH_APP_CALLBACK_URL = "com.giannicolafrancesco.bite.oauth://google-health"
```

Set secrets without writing them to a tracked file:

```sh
wrangler secret put GOOGLE_HEALTH_CLIENT_SECRET
openssl rand -hex 32 | wrangler secret put GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY
printf 'Bearer %s' "$(openssl rand -hex 32)" | wrangler secret put GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION
```

The Google token key is intentionally separate from
`FILE_ENCRYPTION_MASTER_KEY`. OAuth secrets use AES-256-GCM with HKDF purpose
separation and authenticated context for the user, secret type, key version,
and authorization attempt or connection.

Apply all migrations through `0017_google_health_webhook_inbox.sql`, then deploy. The Worker refuses placeholder
client IDs, non-HTTPS callbacks, callback path changes, URL credentials, custom
ports, or an unexpected iOS callback scheme.

## API lifecycle

- `POST /v1/integrations/google-health/authorization-sessions`
  creates one pending ten-minute state/PKCE attempt per Bite user.
- `GET /oauth/google-health/callback` is Google's fixed public HTTPS callback.
  It atomically consumes state and redirects to the app with only opaque
  `attempt_id` and `outcome` values.
- `GET /v1/integrations/google-health` is the authenticated source of truth for
  connected, reauthorization-required, revocation-pending, and partial-scope
  states.
- `POST /v1/integrations/google-health/sync` runs at most ten raw-v4 pages per
  request (four by default), with a 42-day initial window configurable up to
  90 days. `rescanDays` starts an explicit authoritative repair window of up
  to 90 days when no scan is already active. Incremental windows overlap by
  seven days to absorb delayed device uploads. The checkpoint pins the filter
  bounds and page token until the last page. A
  completed window is replay-safe: changed canonical payloads create immutable
  revisions and records absent from the complete authoritative window receive
  tombstone revisions. Partial, malformed, denied, or rate-limited scans never
  infer deletion. A bounded minute cron continues partial scans fairly, one
  page per due checkpoint and at most 16 checkpoints per sweep. Completed
  streams are not polled again for 15 minutes, and transient failures retain
  their longer retry deadline.
- `DELETE /v1/integrations/google-health?deleteImportedData=true` immediately
  blocks token use and deletes imported Google observations. If Google is
  temporarily unavailable, encrypted revocation material remains in a
  `revocation_pending` row for retry; Bite does not claim remote revocation.

## Signed webhook subscriber

Register the public HTTPS endpoint `/webhooks/google-health` as a Google Health
subscriber and configure `endpointAuthorization.secret` to the exact value in
the Worker secret `GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION`. Never store that value
in `wrangler.toml`, Xcode, logs, or acceptance artifacts. The endpoint implements
Google's mandatory two-call challenge: the authorized verification request
returns 201 and the same request without credentials returns 401.

For data notifications, Bite verifies both the exact Authorization value and
the `GOOGLE-HEALTH-API-SIGNATURE` over the unmodified raw body. The verifier
fetches only Google's fixed HTTPS keyset URL, accepts enabled TINK-prefixed
ECDSA-P256 public keys, refreshes once for a rotated unknown key, bounds the
keyset and request bodies, and fails closed if verification is unavailable.
Verified notifications are acknowledged with 204 after a privacy-minimized,
idempotent D1 inbox insert. Raw payloads, Google health user IDs and subscription
names are not retained in the inbox. A bounded minute cron reconciles the exact
physical interval asynchronously; duplicate deliveries cannot create duplicate
work. Disconnect and account deletion remove/fence all queued webhook work.

Official references:

- [Google Health webhook subscriptions](https://developers.google.com/health/webhooks)
- [Create subscriber](https://developers.google.com/health/reference/rest/v4/projects.subscribers/create)
- [Official rotating public keyset](https://www.gstatic.com/googlehealthapi/webhooks/webhooks_public_keyset.json)

Rotate the endpoint Authorization secret in this exact order:

1. copy the currently deployed `GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION` into
   `GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION` and deploy;
2. generate and deploy a new `GOOGLE_HEALTH_WEBHOOK_AUTHORIZATION`, while the
   previous value remains accepted;
3. patch Google's subscriber `endpointAuthorization` to the new exact value
   and confirm its authorized/unauthorized verification handshake succeeds;
4. remove `GOOGLE_HEALTH_WEBHOOK_PREVIOUS_AUTHORIZATION` and deploy again.

Never remove the prior value before Google confirms the subscriber patch, and
never retain it after the rotation has been verified.

The initial sync deliberately uses raw `dataPoints.list`, not `:reconcile`,
because raw points retain `DataSource` device/application/platform lineage.
Enabled physical-time records are `steps`, `heart-rate`, `weight`, `body-fat`
and sleep-stage segments. Sleep uses Google's documented civil-end list filter,
widens each query across the complete UTC-12 through UTC+14 civil envelope,
then admits sessions using the authoritative physical interval returned in the
row. This prevents timezone and DST boundaries from advancing a watermark past
an unseen sleep. Stored stage facts retain their provider timestamps and offsets.
Each stage also retains its parent provider-session end solely for reconciliation,
so an edit or deletion tombstones every stage of a session even when that sleep
crosses the checkpoint boundary.
Daily resting heart rate and daily HRV are stored in the separate
`health_civil_observations` contract. They carry a user civil date and never a
synthesized midnight UTC instant. Daily SpO2, temperature and respiratory rate
remain disabled until their exact field/protocol mappings are implemented.

Disconnect first changes the credential state to `revocation_pending`, which
is also the database write fence for every sync insert. Only then does it
delete imported observations and cursor state. An in-flight Google response
therefore cannot recreate rows after a successful disconnect-and-delete.

## Live acceptance gate

Google does not document a separate Health API sandbox. A production claim
therefore requires an allowlisted real Google account and real synced data.
Before merging the integration stack into a release branch, record evidence of:

- connection from a physical iPhone through the system browser;
- consent limited to the four read-only scopes above;
- `healthUserId` binding from `users/me/identity`;
- app relaunch with the connection still valid;
- access-token refresh after expiry;
- partial-scope denial shown as limited coverage;
- disconnect, remote grant revocation, and local imported-data deletion;
- reconnect after `invalid_grant` with a newly issued refresh token;
- a supported Fitbit record reaching Google and then Bite's PR 6 backfill
  pipeline, with its actual device/app provenance retained.

Projects in Testing require allowlisted users and normally issue refresh tokens
that expire after seven days. Unverified apps are capped at 100 users. Public
release requires Google's OAuth verification, and restricted Health scopes may
require recurring CASA security assessment. These are external release gates,
not conditions that unit tests can simulate.

The iOS Release build also requires two deployment inputs that are deliberately
absent from source control: a target-specific `GoogleService-Info.plist` and an
HTTPS origin supplied as `BITE_API_BASE_URL` (for example through a protected
CI xcconfig). The URL must be an origin only, with no `/v1` suffix. Provision
the App ID and signing profile with Sign in with Apple. Without these inputs
Bite fails closed at sign-in or before the first API request.
