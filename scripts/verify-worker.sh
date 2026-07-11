#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/worker"

npm run typecheck
npm test
npm run db:migrate:check
npm run science:verify
npm run deploy:check
npm audit --omit=optional --audit-level=high
