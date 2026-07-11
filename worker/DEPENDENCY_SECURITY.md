# Dependency security policy

CI runs `npm audit --omit=optional --audit-level=high` and currently reports
zero vulnerabilities in required runtime and development dependencies.

The full optional-dependency audit is tracked separately. Firebase Admin ships
optional Google Cloud Storage dependencies even though Bite imports only
Firebase authentication. As of 2026-07-10, npm reports advisories in that
unused optional storage subtree (`@google-cloud/storage`, `fast-xml-builder`,
`form-data`, `gaxios`, `retry-request`, `teeny-request`, and `uuid`). These
packages are not imported into the Worker bundle. They cannot be removed
individually through Firebase Admin's package contract, and forcing incompatible
transitive major versions would be less safe than tracking the upstream fix.

Rules:

- required-dependency high/critical findings fail CI;
- the full audit is reviewed on every dependency update;
- optional findings must be re-evaluated if Bite adopts Firebase Storage or
  any affected package becomes reachable in the deployed bundle;
- no advisory is described as fixed unless both the lockfile and relevant
  runtime path are verified.
