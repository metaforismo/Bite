import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REQUIRED_CHECKS, validateAcceptance, verifyAcceptanceArtifacts } from "./verify-fitbit-acceptance.mjs";
import { findProhibitedClaims } from "./verify-science-claims.mjs";

test("claim negation applies only to the matched predicate", () => {
  assert.equal(findProhibitedClaims("Fitbit calculates your biological age.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit data\ncalculates your\nbiological age.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit does not calculate your biological age.").length, 0);
  assert.equal(findProhibitedClaims("We do not store tokens. Fitbit calculates your biological age.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit calculates your biological age. Bite does not make clinical claims.").length, 1);
  assert.equal(findProhibitedClaims("We do not store tokens; Fitbit calculates your biological age.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit does not continuously sync, but calculates your biological age.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit is not a medical device, yet predicts your pace of aging.").length, 1);
  assert.equal(findProhibitedClaims("Fitbit never stores raw HRV and determines biological age.").length, 1);
  assert.equal(findProhibitedClaims("Bite recovery is not clinical context; your recovery is 84%.").length, 1);
});

test("physical acceptance requires and hashes real redacted evidence files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bite-fitbit-evidence-"));
  try {
    const evidence = [];
    for (const id of REQUIRED_CHECKS) {
      const contents = Buffer.from(`redacted staging evidence for ${id}\n`);
      await writeFile(join(directory, `${id}.log`), contents);
      evidence.push({ id, kind: "redacted_log", path: `${id}.log`, sha256: createHash("sha256").update(contents).digest("hex"), bytes: contents.length, capturedAt: "2026-07-11T12:00:00Z" });
    }
    const record = {
      schemaVersion: 1, commitSha: "a".repeat(40), completedAt: "2026-07-11T12:00:00Z",
      owner: "release-owner", environment: "staging", dataKind: "real_synced_fitbit_data",
      evidence, checks: REQUIRED_CHECKS.map((id) => ({ id, status: "passed", evidenceIds: [id], notes: "Identifiers redacted." })),
    };
    const recordPath = join(directory, "record.json");
    await writeFile(recordPath, JSON.stringify(record));
    assert.deepEqual(validateAcceptance(record, { expectedSha: "a".repeat(40) }), []);
    assert.deepEqual(await verifyAcceptanceArtifacts(record, recordPath), []);
    record.evidence[0].sha256 = "b".repeat(64);
    assert.match((await verifyAcceptanceArtifacts(record, recordPath))[0], /SHA-256 mismatch/);
    assert.match(validateAcceptance(record, { expectedSha: "c".repeat(40) }).join("\n"), /does not match/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("acceptance rejects reused evidence, symlinks, escapes, and credential-shaped screenshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bite-fitbit-evidence-"));
  const outside = await mkdtemp(join(tmpdir(), "bite-fitbit-outside-"));
  try {
    const contents = Buffer.from("Bearer leaked-credential");
    await writeFile(join(outside, "outside.png"), contents);
    await mkdir(join(directory, "artifacts"));
    await symlink(join(outside, "outside.png"), join(directory, "artifacts", "linked.png"));
    const evidence = REQUIRED_CHECKS.map((id, index) => ({
      id, kind: index === 0 ? "screenshot" : "redacted_log", path: index === 0 ? "artifacts/linked.png" : `${id}.log`,
      sha256: createHash("sha256").update(contents).digest("hex"), bytes: contents.length, capturedAt: "2026-07-11T12:00:00Z",
    }));
    for (const item of evidence.slice(1)) await writeFile(join(directory, item.path), contents);
    const record = {
      schemaVersion: 1, commitSha: "a".repeat(40), completedAt: "2026-07-11T12:00:00Z", owner: "owner",
      environment: "staging", dataKind: "real_synced_fitbit_data", evidence,
      checks: REQUIRED_CHECKS.map((id) => ({ id, status: "passed", evidenceIds: [id], notes: "redacted" })),
    };
    const recordPath = join(directory, "record.json");
    await writeFile(recordPath, JSON.stringify(record));
    const artifactErrors = await verifyAcceptanceArtifacts(record, recordPath);
    assert.match(artifactErrors.join("\n"), /symbolic links are forbidden/);
    assert.match(artifactErrors.join("\n"), /credential-shaped content/);
    await symlink(outside, join(directory, "linked-directory"));
    const parentEscape = { ...evidence[0], id: "parent-symlink-escape", path: "linked-directory/outside.png" };
    assert.match((await verifyAcceptanceArtifacts({ evidence: [parentEscape] }, recordPath)).join("\n"), /outside record directory/);
    record.checks[1].evidenceIds = [record.checks[0].evidenceIds[0]];
    const structuralErrors = validateAcceptance(record, { expectedSha: "a".repeat(40) }).join("\n");
    assert.match(structuralErrors, /already assigned/);
    assert.match(structuralErrors, /content digests must be unique/);

    const hardlinkContents = Buffer.from("distinct redacted hardlink evidence");
    await writeFile(join(directory, "hardlink-source.log"), hardlinkContents);
    await link(join(directory, "hardlink-source.log"), join(directory, "hardlink-alias.log"));
    const hardlinkEvidence = ["hardlink-source.log", "hardlink-alias.log"].map((path, index) => ({
      id: `hardlink-${index}`, kind: "redacted_log", path,
      sha256: createHash("sha256").update(hardlinkContents).digest("hex"), bytes: hardlinkContents.length,
      capturedAt: "2026-07-11T12:00:00Z",
    }));
    assert.match((await verifyAcceptanceArtifacts({ evidence: hardlinkEvidence }, recordPath)).join("\n"), /hard-linked artifact/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
