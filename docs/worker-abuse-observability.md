# Worker abuse protection and observability

## Admission boundaries

Migration `0013_abuse_rate_limits.sql` installs atomic fixed-window counters in
D1. Each key is `HMAC-SHA256(ABUSE_HMAC_KEY, namespace + subject)`, so the
operational table never contains a raw client IP or Firebase UID.

| Boundary | Budget | Scope |
| --- | ---: | --- |
| Public edge | 180/minute | Cloudflare connecting IP for `/v1/*` and the fixed Google callback |
| Authenticated API | 120/minute | Verified Firebase user |
| Paid/provider operation | 20/minute | Chat turns, encrypted file uploads/analysis and manual Google sync per verified user |

Rejected requests return `429`, `Retry-After`, and rate-limit headers. D1 or key
configuration failure returns `503` with a short retry hint. It never falls back
to an in-memory counter or admits an unmetered paid operation. Expired counters
are removed in bounded batches by the daily cron.

When protection is enabled, a missing `CF-Connecting-IP` on `/v1/*` or the
Google callback also returns `503`; it is not treated as an anonymous bypass.

`ABUSE_HMAC_KEY` must be independent from encryption and privacy-receipt keys,
random, and at least 32 characters. Set it with `wrangler secret put`. Deploy
with `ABUSE_RATE_LIMIT_ENABLED="true"`; the false setting exists only so unit
tests that create partial schemas can isolate unrelated route contracts.

## Correlation and logging contract

The Worker ignores client correlation values and generates a UUID for every
request. It returns that value as `X-Request-ID` and includes it in safe error
responses. Structured `http_request` events contain:

- request ID;
- HTTP method;
- normalized route template (never the query string or object/user ID);
- response status and low-cardinality outcome;
- latency in milliseconds.

Logs must not contain request or query bodies, authorization headers, cookies,
email, IP address, Firebase UID, health measurements, filenames, prompts,
Google Health identity, or exception messages. Unhandled errors emit only the
exception type and request metadata. Operators should alert on `server_error`,
`rate_limit_unavailable`, elevated `rate_limited`, and sustained latency by
route template.

## Verification

Before deployment:

1. Apply migration 0013 and install `ABUSE_HMAC_KEY`.
2. Confirm `ABUSE_RATE_LIMIT_ENABLED=true` in the deployed environment.
3. Run `npm run typecheck`, `npm test`, and `npm run db:migrate:check`.
4. In staging, verify 429/503 bodies contain no subject data and confirm a raw
   IP, Firebase UID, token, prompt and health payload never appear in logs or
   `abuse_rate_limits`.
5. Confirm dashboards group by the normalized route and outcome, not user.
