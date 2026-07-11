# Privacy export and account deletion

This document defines Bite's implemented privacy lifecycle and its verification boundary. It is an engineering contract, not a claim that local tests can certify external provider state.

## Local archive

Settings can create a standard POSIX tar containing `bite-local-privacy-archive` manifest format version 2. The archive contains:

- one transactionally consistent SQLite image created with SQLite's online-backup API (not separately copied WAL/SHM files);
- counts for every model in the 26-model user-data registry;
- every regular file in the local food-photo directory;
- Bite-owned UserDefaults settings;
- the app-group widget snapshot when present.

Every entry records its logical path, media type, byte count and SHA-256. Files are streamed directly into tar, so the exporter does not retain a second base64 copy or a whole final JSON container in memory. The manifest has explicit `local` and `cloud` namespaces; a local archive never implies that cloud data was included. Store/photo I/O and hashing run off the main actor. Temporary archive names are unique, use complete file protection, are removed after sharing, and are removed by the local wipe.

## Cloud archive

`POST /v1/privacy/exports` creates a durable job. `Idempotency-Key` is required and stored only as an HMAC. The runner captures at most one bounded unit per lease:

1. each classified exportable D1 table is paginated by `rowid` into JSON chunks;
2. declared credential and operational columns are removed by the central registry;
3. D1 chunks are encrypted with the user's HKDF-derived AES-GCM key and job/path AAD;
4. stored encrypted file objects are copied without creating a plaintext R2 object;
5. a manifest records entry IDs, paths, row counts, plaintext sizes, SHA-256 values, exclusions and the bounded-capture consistency model.

Authenticated downloads decrypt one entry at a time and verify byte count plus SHA-256 before returning it with `Cache-Control: no-store` and `nosniff`. The iOS cloud exporter downloads every manifest entry, verifies it again, and creates a protected share file. Server export objects expire after 24 hours or can be deleted immediately.

The export is a resumable bounded capture, not a single D1 transaction. The manifest says so explicitly because data may change between chunks.

## Account deletion

Creation requires:

- a Firebase identity token checked for revocation;
- a non-anonymous provider;
- `auth_time` within five minutes;
- an `Idempotency-Key`.
- `LEGACY_FILE_VECTOR_AUDIT_COMPLETE=true`, set only after the deployed file-vector index has been audited or rebuilt. This fail-closed gate prevents pre-ledger vectors from being falsely reported as deleted.

The durable state machine advances in this order:

1. `fence`: install the global barrier, cancel OAuth attempts and stop Google leases;
2. `google_revoke`: revoke the refresh token; `invalid_token` is already revoked;
3. `vectorize`: delete inventoried memory/file vectors and legacy memory IDs;
4. `r2`: repeatedly empty both the user-file and privacy-export prefixes;
5. `d1`: delete every classified dependent table in foreign-key-safe batches;
6. `quiescence`: require two empty D1/R2/vector sweeps;
7. `identity`: delete the D1 user row, revoke Firebase sessions, delete the Firebase identity, then remove the raw UID from the receipt.

While a deletion is active, all normal authenticated reads and writes return `409 account_deletion_in_progress`. The public Google callback, scheduled Google sync, request logger, chat finalization, memory extraction, health ingestion, file upload and lab analysis all re-check the same barrier so an in-flight operation cannot silently recreate data.

Google outages retry with bounded exponential backoff. After 24 hours the encrypted local credential is crypto-shredded and the receipt states `revocation_unconfirmed_deadline`; Bite does not misreport that as confirmed Google revocation.

Source data in Apple Health, Google Health or Fitbit is not deleted. Bite removes only Bite-owned copies and authorization. The deletion UI states this before confirmation.

## Verification gates

Automated gates cover registry completeness, secret exclusions, fresh/adopted migration paths, idempotency, recent authentication, cross-user job isolation, encrypted archive storage, checksum download, two-user D1/R2/vector deletion, two empty sweeps, Firebase-last ordering through an injected adapter, Worker typecheck/tests/dry-run, and iOS Debug/Release/tests.

Before production deletion can be certified, staging must also prove with disposable real accounts:

- Google consent and revocation behavior;
- Firebase session revocation and identity absence;
- existing deployed Vectorize indexes contain no unledgered historical file vectors;
- R2 pagination and latency at the largest supported account size;
- cloud export CPU, memory and download behavior at that size;
- the selected deletion-receipt and processor retention periods have been approved.
