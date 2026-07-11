import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { app } from "../src/index";
import { __setTestVerifier } from "../src/middleware/auth";

const uid = "bio-age-route-test";

beforeAll(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.exec(
    "CREATE TABLE IF NOT EXISTS request_log (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, firebase_uid text, path text NOT NULL, method text NOT NULL, status integer NOT NULL, latency_ms integer NOT NULL, created_at integer NOT NULL);"
  );
  await db.exec(
    "CREATE TABLE IF NOT EXISTS bio_age_snapshots (id text PRIMARY KEY NOT NULL, firebase_uid text NOT NULL, computed_at integer NOT NULL, chronological_age integer NOT NULL, biological_age real NOT NULL, confidence real NOT NULL, breakdown_json text NOT NULL, model_id text NOT NULL, model_version integer NOT NULL, source_lab_report_id text, input_digest text);"
  );
});

afterEach(async () => {
  __setTestVerifier(null);
  await (env as unknown as { DB: D1Database }).DB
    .prepare("DELETE FROM bio_age_snapshots WHERE firebase_uid = ?")
    .bind(uid)
    .run();
});

describe("GET /v1/bio-age contract v2", () => {
  it("returns an explicit versioned not-ready state", async () => {
    __setTestVerifier(async () => ({ uid }));
    const response = await app.fetch(
      new Request("https://bite.test/v1/bio-age", {
        headers: { Authorization: "Bearer test" },
      }),
      env as unknown as Record<string, unknown>
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ contractVersion: 2, ready: false });
  });

  it("does not expose legacy heuristic snapshots and labels coverage precisely", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    await db.prepare(
      "INSERT INTO bio_age_snapshots (id, firebase_uid, computed_at, chronological_age, biological_age, confidence, breakdown_json, model_id, model_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind("legacy", uid, 1, 42, 30, 0.99, "{}", "legacy-heuristic-v0", 0).run();
    __setTestVerifier(async () => ({ uid }));

    const hiddenLegacy = await app.fetch(
      new Request("https://bite.test/v1/bio-age", { headers: { Authorization: "Bearer test" } }),
      env as unknown as Record<string, unknown>
    );
    expect(await hiddenLegacy.json()).toEqual({ contractVersion: 2, ready: false });

    await db.prepare(
      "INSERT INTO bio_age_snapshots (id, firebase_uid, computed_at, chronological_age, biological_age, confidence, breakdown_json, model_id, model_version, source_lab_report_id, input_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind("pheno", uid, 2, 42, 34.7, 0.2, "{\"evidence\":[]}", "levine-clinical-phenoage", 1, "lab-1", "digest").run();

    const response = await app.fetch(
      new Request("https://bite.test/v1/bio-age", { headers: { Authorization: "Bearer test" } }),
      env as unknown as Record<string, unknown>
    );
    const body = await response.json() as Record<string, unknown>;
    expect(body.contractVersion).toBe(2);
    expect(body.ready).toBe(true);
    expect(body.dataCoverage).toBe(1);
    expect(body).not.toHaveProperty("confidence");
    expect(body.sourceLabReportId).toBe("lab-1");
  });
});
