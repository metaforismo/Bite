# bite-worker

Cloudflare Worker backend for the Bite AI health agent.

Stack:

- Hono + TypeScript
- Cloudflare D1 (relational) via Drizzle ORM
- Cloudflare R2 (encrypted file uploads)
- Cloudflare Vectorize (memory + file embeddings)
- Firebase Admin (JWT verification)
- OpenRouter (LLM gateway, accessed via the OpenAI SDK)

## Install

```sh
pnpm install
```

## Set up D1

Create the database, then paste the returned `database_id` into `wrangler.toml` (the `YOUR_D1_ID_HERE` placeholder):

```sh
wrangler d1 create bite_db
```

Apply the initial migration locally and remotely:

```sh
pnpm db:migrate:local
pnpm db:migrate:remote
```

When you change `src/db/schema.ts`, author and review the matching SQL file in
`migrations/`. Then run `pnpm db:migrate:check`; it verifies both a fresh D1
and the documented pre-consolidation adoption path. Existing remote databases
must follow [`docs/d1-migration-adoption.md`](../docs/d1-migration-adoption.md)
before the first consolidated migration run.

## Set secrets

```sh
wrangler secret put OPENROUTER_API_KEY
wrangler secret put FIREBASE_PROJECT_ID
wrangler secret put FIREBASE_CLIENT_EMAIL
wrangler secret put FIREBASE_PRIVATE_KEY            # paste the PEM with \n escapes
wrangler secret put FILE_ENCRYPTION_MASTER_KEY      # `openssl rand -hex 32`
wrangler secret put GOOGLE_HEALTH_CLIENT_SECRET
wrangler secret put GOOGLE_HEALTH_TOKEN_ENCRYPTION_KEY # separate `openssl rand -hex 32`
wrangler secret put PRIVACY_SUBJECT_HMAC_KEY          # independent `openssl rand -hex 32`
wrangler secret put ABUSE_HMAC_KEY                    # another independent `openssl rand -hex 32`
```

Set a non-secret key label in `wrangler.toml` (for example
`FILE_ENCRYPTION_KEY_ID = "2026-07"`). Every object stores that label, never
the key itself. To rotate without making existing documents unreadable:

1. Move the old label/key to `FILE_ENCRYPTION_PREVIOUS_KEY_ID` and the
   `FILE_ENCRYPTION_PREVIOUS_MASTER_KEY` secret.
2. Install a new `FILE_ENCRYPTION_KEY_ID` and `FILE_ENCRYPTION_MASTER_KEY`.
3. Keep both keys until a reviewed, auditable re-encryption job has migrated
   every retained object and verified that no previous-key objects remain.

The runtime can read one previous key, but this repository does not yet ship
the bulk re-encryption job. Do not remove the previous secret or claim rotation
complete until that operational tool lands.

Objects uploaded before the encrypted-object format was introduced have no
authenticated encryption metadata and are deliberately rejected. Delete them
and ask the user to upload the source again; do not add a plaintext fallback.

For local development you can put the same names in a `.dev.vars` file (gitignored).

## Run locally

```sh
pnpm dev
```

Worker listens on `http://localhost:8787`. Health check (requires a valid Firebase ID token):

```sh
curl -H "Authorization: Bearer $FIREBASE_ID_TOKEN" http://localhost:8787/v1/health
```

## Test

Query plans and bounded scheduler invariants are documented in
[`../docs/worker-performance.md`](../docs/worker-performance.md). Run
`npm run perf:verify` whenever health storage or scheduling queries change.

```sh
pnpm test
```

Tests run in the real Workers runtime via `@cloudflare/vitest-pool-workers`.

## Typecheck

```sh
pnpm typecheck
```

## Deploy

```sh
pnpm deploy
```

## Routes

- `GET  /v1/health` — auth probe, returns `{ ok, uid }`
- `POST /v1/chat/threads` — create a chat thread
- `GET  /v1/chat/threads` — list threads (50 most recent)
- `GET  /v1/chat/threads/:id` — thread + last 100 messages
- `POST /v1/health-observations` — idempotent source-attributed Apple observation batch; Google is server-managed
- `GET  /v1/health-observations/export` — authenticated, no-store, cursor-paginated raw observation export
- `GET  /v1/health-trends/eligibility` — domain-only calibration, freshness and data-quality evidence; no composite or aging score
- `POST /v1/integrations/google-health/authorization-sessions` — start one-time state + PKCE consent
- `GET  /v1/integrations/google-health` — authoritative connection and granted-scope status
- `GET  /v1/integrations/google-health/devices` — paginated paired-device inventory; cached briefly, source identifiers pseudonymized, hardware addresses discarded
- `GET  /v1/health/presentation?windowDays=1&preferredProvider=google_health` — source-attributed cross-provider presentation; automatic selection fails closed on material disagreement
- `POST /v1/integrations/google-health/sync` — bounded, resumable raw-v4 backfill/incremental scan
- `DELETE /v1/integrations/google-health?deleteImportedData=true` — revoke and optionally delete imports
- `POST /v1/privacy/exports` — create an idempotent, encrypted, resumable cloud export job
- `GET  /v1/privacy/exports/:id` — poll export state
- `GET  /v1/privacy/exports/:id/manifest` — download the authenticated checksum manifest
- `GET  /v1/privacy/exports/:id/entries/:entryId` — download and integrity-check one archive entry
- `DELETE /v1/privacy/exports/:id` — remove an export before its automatic 24-hour expiry
- `POST /v1/privacy/account-deletions` — create a recently authenticated account-erasure job
- `GET  /v1/privacy/account-deletions/:id` — advance and poll resumable erasure
- `GET  /oauth/google-health/callback` — fixed public Google OAuth callback; never accepts a client redirect

All `/v1/*` routes require a Firebase ID token in the `Authorization: Bearer …` header.

## Notes

- `firebase-admin` requires `nodejs_compat`, already set in `wrangler.toml`.
- File uploads are validated and encrypted before R2 with a per-user AES-256-GCM key derived from `FILE_ENCRYPTION_MASTER_KEY` via HKDF-SHA256 (`src/encryption.ts`). File ID and MIME type are authenticated as AAD, and SHA-256 plus plaintext length are verified after decryption. Rotation supports one previous key while objects are re-encrypted.
- Upload and lab-analysis claims are atomically fenced in D1. Every upload claim writes a distinct R2 object and only the winning claim can publish its key; repeated REST or Coach analysis requests reuse the completed report or return `analyzing` instead of starting another paid model call.
- Google OAuth credentials use a separate master key, purpose/context-bound HKDF, AES-256-GCM, one-use state, PKCE S256, and token-version compare-and-swap. See [`docs/google-health-oauth-setup.md`](../docs/google-health-oauth-setup.md).
- Google sync reads raw `dataPoints.list` pages so source app/device/platform provenance is retained. Physical-time `steps`, `heart-rate`, `weight`, `body-fat`, and sleep-stage segments retain provider timestamps and offsets. Daily resting heart rate and daily HRV use a separate civil-only table because Google supplies a user date, not an instant; Bite never invents midnight UTC. Page tokens are persisted with fixed window bounds, and absence becomes a tombstone only after every page in that authoritative window has been stored. Real-account staging remains a release gate because Google does not provide a Health API sandbox.
- Paired-device access requires `googlehealth.settings.readonly`; existing connections missing it report `google_health_reauthorization_required`. Only normalized product/type/battery/sync/features plus a tenant-bound opaque identifier are cached. Raw Google payloads, resource names, MAC addresses and serial numbers are never persisted or returned. An expired cache may be served explicitly as `status: "stale"` during a transient provider failure.
- The unified presentation retains every candidate's provider and lineage. With no explicit preference, values differing by more than 10% (or with incompatible units) return `status: "conflict"` and `value: null`; they are never silently averaged. Multiple same-provider lineages also fail closed instead of being summed. `preferredProvider` explicitly resolves only a cross-provider disagreement, returns the chosen value as `available` with low confidence plus a conflict warning, and remains visible in `sourcePreference`. Presentation and Coach windows use exact IANA local-midnight boundaries, including 23/25-hour DST days.
- Sleep summaries survive missing/rejected stages and distinguish naps. Mapping failures are quarantined per point; valid peers continue, while deletion-by-absence is disabled for an incomplete scan. Healthspan requires an explicit IANA `civilTimeZoneId` and derives civil windows/freshness without treating a provider date as a physical instant.
- A minute cron gives each due Google checkpoint one page per fair sweep (16 jobs maximum), while completed streams wait 15 minutes before polling again and retry-limited streams honor their stored backoff. Observation and membership inserts are fenced by both the connected credential state and the exact scan lease, so disconnect-and-delete wins over an in-flight provider response.
- Privacy creation requests require `Idempotency-Key`; account deletion also requires a non-anonymous Firebase token with `auth_time` no more than five minutes old. `PRIVACY_SUBJECT_HMAC_KEY` must be an independent secret of at least 32 characters. The minute cron advances bounded jobs; the daily cron expires cloud export objects after 24 hours.
- Privacy exports are encrypted at rest and expose plaintext only through authenticated, `no-store` downloads whose byte length and SHA-256 are rechecked. Google token/PKCE ciphertext, page tokens, claim tokens, storage keys and internal leases are never exported.
- The deletion receipt is intentionally retained without a raw Firebase UID after completion. Real Google revocation, Firebase deletion, historical Vectorize contents and large R2 prefixes remain staging release gates; local tests cannot certify those external systems.
- Keep `LEGACY_FILE_VECTOR_AUDIT_COMPLETE="false"` until the deployed file-vector index has been audited or rebuilt after migration 0011. Account deletion returns `503 legacy_file_vector_audit_required` while this gate is closed.
- The LLM router (`src/llm/router.ts`) maps `cheap`/`vision` flags to OpenRouter model ids; pass `model:` to override explicitly.
- Request admission uses atomic D1 fixed-window counters. Subjects are HMAC-pseudonymized with `ABUSE_HMAC_KEY`; raw IP addresses and Firebase UIDs are never stored in the counter table. Public edge traffic is limited to 180 requests/minute per IP, authenticated traffic to 120/minute per user, and paid chat/file-upload/file-analysis/manual-sync operations to 20/minute per user. A counter failure returns `503` instead of silently bypassing the security boundary. Keep `ABUSE_RATE_LIMIT_ENABLED="true"` in every deployed environment.
- Every response includes a server-generated `X-Request-ID`. Structured logs contain only that ID, method, normalized route template, status, low-cardinality outcome and latency. Never add request/query bodies, authorization values, email, raw IP, Firebase UID, health values, filenames, prompts or provider identifiers to edge logs.
