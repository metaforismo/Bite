# Worker performance contract

The health pipeline is intentionally bounded rather than benchmarked against a
developer laptop wall clock. D1 and external Google latency make elapsed-time
thresholds noisy and unsuitable for CI.

## Verified invariants

- Presentation window queries use tenant/provider/time indexes. `npm run
  perf:verify` applies every migration to a fresh SQLite database and asserts
  the production query shapes select those indexes with `EXPLAIN QUERY PLAN`.
- The polling sweep admits at most 32 jobs and runs at most four by default
  (hard-capped at eight). It orders the first due checkpoint for every user
  before a second checkpoint for any user.
- Every polling job processes one Google page per sweep. Checkpoint leases and
  page tokens preserve progress across invocations.
- The webhook inbox admits at most 32 deliveries and drains at most four at a
  time by default, hard-capped at eight. Every item is separately leased.
- Presentation responses are window-bounded and contain normalized candidates;
  raw Google payloads are never returned.

Run the deterministic verification with:

```sh
cd worker
npm run perf:verify
npx vitest run tests/googleHealthSync.test.ts tests/googleHealthWebhook.test.ts tests/healthPresentation.test.ts
```

Do not add an index based only on intuition. Add the exact production query to
`verify-performance.mjs` and keep its query-plan assertion with the migration.
