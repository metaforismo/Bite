import { lstat, readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_CHECKS = [
  "oauth_system_browser", "minimum_scopes", "identity_binding", "paired_device_inventory",
  "real_record_provenance", "partial_permission", "token_refresh", "incremental_sync",
  "correction_and_tombstone", "offline_and_resume", "disconnect_revoke_delete",
  "healthspan_claim_boundary",
];

const FORBIDDEN_KEY = /(?:token|secret|authorization|healthUserId|sourceOriginId|externalRecordId|serial|macAddress)/i;
const SHA = /^[a-f0-9]{40}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function validateAcceptance(record, { template = false, expectedSha } = {}) {
  const errors = [];
  if (record.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (!template && !SHA.test(record.commitSha ?? "")) errors.push("commitSha must be the tested 40-character Git SHA");
  if (!template && !SHA.test(expectedSha ?? "")) errors.push("expectedSha must be supplied from the release environment");
  if (!template && SHA.test(expectedSha ?? "") && record.commitSha !== expectedSha) errors.push("commitSha does not match expectedSha");
  if (!template && !ISO_DATE.test(record.completedAt ?? "")) errors.push("completedAt must be an ISO-8601 UTC timestamp");
  if (!template && !(typeof record.owner === "string" && record.owner.trim())) errors.push("owner is required");
  if (record.environment !== "staging") errors.push("environment must be staging");
  if (record.dataKind !== "real_synced_fitbit_data") errors.push("dataKind must be real_synced_fitbit_data");
  if (!Array.isArray(record.evidence)) errors.push("evidence must be an array");
  const evidence = new Map((record.evidence ?? []).map((item) => [item.id, item]));
  if ((record.evidence ?? []).length !== evidence.size) errors.push("evidence IDs must be unique");
  const artifactPaths = (record.evidence ?? []).map((item) => item.path);
  const artifactDigests = (record.evidence ?? []).map((item) => item.sha256);
  if (artifactPaths.length !== new Set(artifactPaths).size) errors.push("evidence artifact paths must be unique");
  if (!template && artifactDigests.length !== new Set(artifactDigests).size) errors.push("evidence artifact content digests must be unique per check");
  if (!Array.isArray(record.checks)) errors.push("checks must be an array");
  const checks = new Map((record.checks ?? []).map((check) => [check.id, check]));
  const claimedEvidenceIds = new Set();
  for (const id of REQUIRED_CHECKS) {
    const check = checks.get(id);
    if (!check) { errors.push(`missing check: ${id}`); continue; }
    const allowed = template ? ["pending", "passed"] : ["passed"];
    if (!allowed.includes(check.status)) errors.push(`${id}: status must be ${allowed.join(" or ")}`);
    if (!Array.isArray(check.evidenceIds)) errors.push(`${id}: evidenceIds must be an array`);
    if (!template && !(check.evidenceIds?.length > 0)) errors.push(`${id}: at least one evidence artifact is required`);
    for (const evidenceId of check.evidenceIds ?? []) {
      if (!evidence.has(evidenceId)) errors.push(`${id}: unknown evidence artifact ${evidenceId}`);
      if (!template && claimedEvidenceIds.has(evidenceId)) errors.push(`${id}: evidence artifact ${evidenceId} is already assigned to another check`);
      claimedEvidenceIds.add(evidenceId);
    }
    if (typeof check.notes !== "string") errors.push(`${id}: notes must be a string`);
  }
  if ((record.checks ?? []).length !== checks.size) errors.push("check IDs must be unique");
  walk(record, [], errors);
  return errors;
}

export async function verifyAcceptanceArtifacts(record, recordPath) {
  const errors = [];
  const base = dirname(resolve(recordPath));
  const realBase = await realpath(base);
  const seenFiles = new Set();
  for (const item of record.evidence ?? []) {
    if (!(typeof item.id === "string" && item.id.trim())) errors.push("evidence item ID is required");
    if (!['redacted_log', 'redacted_api_json', 'screenshot'].includes(item.kind)) errors.push(`${item.id}: unsupported evidence kind`);
    if (!/^[a-f0-9]{64}$/.test(item.sha256 ?? "")) errors.push(`${item.id}: sha256 is required`);
    if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0) errors.push(`${item.id}: positive byte size is required`);
    if (!ISO_DATE.test(item.capturedAt ?? "")) errors.push(`${item.id}: capturedAt must be ISO-8601 UTC`);
    if (typeof item.path !== "string" || !item.path || isAbsolute(item.path) || normalize(item.path).split(sep).includes("..")) {
      errors.push(`${item.id}: path must remain inside the protected record directory`);
      continue;
    }
    try {
      const absolute = resolve(base, item.path);
      if (!absolute.startsWith(`${base}${sep}`)) throw new Error("outside record directory");
      const linkInfo = await lstat(absolute);
      if (linkInfo.isSymbolicLink()) throw new Error("symbolic links are forbidden");
      const resolvedArtifact = await realpath(absolute);
      if (!resolvedArtifact.startsWith(`${realBase}${sep}`)) throw new Error("resolved artifact is outside record directory");
      const info = await lstat(resolvedArtifact);
      const fileIdentity = `${info.dev}:${info.ino}`;
      if (seenFiles.has(fileIdentity)) errors.push(`${item.id}: hard-linked artifact is already used by another check`);
      seenFiles.add(fileIdentity);
      if (!info.isFile() || info.size !== item.bytes) errors.push(`${item.id}: artifact byte size mismatch`);
      const bytes = await readFile(resolvedArtifact);
      if (createHash("sha256").update(bytes).digest("hex") !== item.sha256) errors.push(`${item.id}: artifact SHA-256 mismatch`);
      // Scan every artifact, including screenshots. This catches mislabeled
      // textual files and plaintext metadata embedded in an image. Binary
      // screenshots still require the manual protected-record review.
      if (/(?:Bearer\s+|ya29\.|1\/\/|-----BEGIN |client_secret|access_token|refresh_token|authorization_code)/i.test(bytes.toString("utf8"))) {
        errors.push(`${item.id}: artifact contains credential-shaped content`);
      }
    } catch (error) {
      errors.push(`${item.id}: artifact unavailable (${error instanceof Error ? error.message : "unknown error"})`);
    }
  }
  return errors;
}

function walk(value, path, errors) {
  if (Array.isArray(value)) return value.forEach((item, index) => walk(item, [...path, String(index)], errors));
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key) && key !== "commitSha") errors.push(`${[...path, key].join(".")}: sensitive or stable provider identifier keys are forbidden`);
    if (typeof child === "string" && /(?:Bearer\s+|ya29\.|1\/\/|-----BEGIN |client_secret)/i.test(child)) errors.push(`${[...path, key].join(".")}: possible credential value is forbidden`);
    walk(child, [...path, key], errors);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2];
  if (!path) {
    console.error("Usage: node scripts/verify-fitbit-acceptance.mjs <record.json> [--template]");
    process.exit(2);
  }
  const template = process.argv.includes("--template");
  const expectedShaIndex = process.argv.indexOf("--expected-sha");
  const expectedSha = expectedShaIndex >= 0 ? process.argv[expectedShaIndex + 1] : process.env.BITE_RELEASE_COMMIT_SHA;
  const record = JSON.parse(await readFile(path, "utf8"));
  const errors = validateAcceptance(record, { template, expectedSha });
  if (!template && errors.length === 0) errors.push(...await verifyAcceptanceArtifacts(record, path));
  if (errors.length) {
    errors.forEach((error) => console.error(error));
    process.exitCode = 1;
  } else console.log(`Fitbit acceptance ${process.argv.includes("--template") ? "template" : "record"} verified.`);
}
