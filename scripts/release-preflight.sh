#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-repository}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ "$MODE" != "repository" && "$MODE" != "production" ]]; then
  echo "Usage: scripts/release-preflight.sh repository|production" >&2
  exit 2
fi

node --test scripts/tests/*.test.mjs
node scripts/validate-release-config.mjs "$MODE"
scripts/verify-worker.sh
scripts/verify-ios.sh

if [[ "$MODE" == "production" ]]; then
  echo "Source and protected production configuration gates passed."
  echo "Deployment, migration and physical-device smoke tests remain explicit operator steps; see docs/release-runbook.md."
fi
