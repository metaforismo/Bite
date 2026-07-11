import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const dir = mkdtempSync(join(tmpdir(), "bite-query-plan-"));
const database = join(dir, "bite.sqlite");
try {
  for (const file of readdirSync(resolve("migrations")).filter((name) => name.endsWith(".sql")).sort()) {
    execFileSync("sqlite3", [database], { input: readFileSync(resolve("migrations", file)), stdio: ["pipe", "pipe", "pipe"] });
  }
  const plans = [
    ["physical presentation", "EXPLAIN QUERY PLAN SELECT * FROM health_observations WHERE firebase_uid='u' AND provider IN ('apple_health','google_health') AND physical_end_at>0 AND physical_start_at<1", "health_observation_presentation_idx"],
    ["civil presentation", "EXPLAIN QUERY PLAN SELECT * FROM health_civil_observations WHERE firebase_uid='u' AND provider IN ('apple_health','google_health') AND civil_date>='2026-01-01' AND civil_date<'2026-01-02'", "health_civil_observation_presentation_idx"],
    ["connection seed", "EXPLAIN QUERY PLAN SELECT firebase_uid FROM google_health_connections WHERE status='connected' ORDER BY updated_at,firebase_uid LIMIT 50", "google_health_connection_seed_idx"],
    ["webhook due", "EXPLAIN QUERY PLAN SELECT id FROM google_health_webhook_inbox WHERE status IN ('pending','retry','processing') AND next_attempt_at<=1 AND (lease_expires_at IS NULL OR lease_expires_at<=1) ORDER BY received_at LIMIT 16", "google_health_webhook_due_idx"],
  ];
  for (const [name, sql, index] of plans) {
    const output = execFileSync("sqlite3", [database, sql], { encoding: "utf8" });
    if (!output.includes(index)) throw new Error(`${name}: expected ${index}\n${output}`);
    process.stdout.write(`${name}: ${index}\n`);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
