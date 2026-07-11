# Protected Fitbit acceptance records

The JSON template in this directory is public because it contains no test result. A completed record and its artifacts contain sensitive operational evidence and belong in the access-controlled release system, not Git.

For each artifact add an `evidence` entry:

```json
{
  "id": "paired-device-redacted",
  "kind": "redacted_api_json",
  "path": "artifacts/paired-device-redacted.json",
  "sha256": "<64 lowercase hex characters>",
  "bytes": 1234,
  "capturedAt": "2026-07-11T12:00:00Z"
}
```

Reference a distinct artifact ID with distinct content from each check's `evidenceIds`; a generic file, identical copy, or hardlink cannot support multiple checks. Generate the digest from the already-redacted artifact, review screenshots manually, and run `BITE_RELEASE_COMMIT_SHA="$(git rev-parse HEAD)" npm run device:verify -- /protected/path/record.json` from `worker/`. The verifier requires the record SHA to equal that independently supplied release SHA, resolves artifact paths relative to the record, rejects traversal and symlinks, verifies file existence/size/SHA-256/inode uniqueness, and scans every artifact's bytes for credential-shaped values.

Do not store OAuth codes or tokens, Google health user IDs, Fitbit serial/MAC addresses, provider source/record IDs, Firebase IDs, email addresses, or unredacted API responses. A validated record proves only that the named commit passed the documented staging exercise on the recorded date. It does not prove clinical accuracy, Google production approval, CASA completion, or later releases.
