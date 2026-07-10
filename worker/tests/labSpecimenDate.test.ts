import { describe, expect, it } from "vitest";
import {
  parseSpecimenDate,
  resolveSingleSpecimenDate,
  verifySpecimenDateEvidence,
} from "../src/jobs/analyze";

describe("lab specimen date parsing", () => {
  const now = Date.parse("2026-07-10T12:00:00Z");

  it("accepts an explicit historical specimen calendar date", () => {
    expect(parseSpecimenDate("2026-06-03", now))
      .toBe(Date.parse("2026-06-03T00:00:00Z"));
  });

  it("fails closed when the specimen date is absent or invalid", () => {
    expect(parseSpecimenDate(undefined, now)).toBeNull();
    expect(parseSpecimenDate("not-a-date", now)).toBeNull();
    expect(parseSpecimenDate("1899-12-31", now)).toBeNull();
    expect(parseSpecimenDate("01/02/2003", now)).toBeNull();
    expect(parseSpecimenDate("2026-02-30", now)).toBeNull();
    expect(parseSpecimenDate("2026-06-03T08:30:00Z", now)).toBeNull();
  });

  it("rejects dates more than one day in the future", () => {
    expect(parseSpecimenDate("2026-07-12T12:00:01Z", now)).toBeNull();
  });
});

describe("source-linked specimen evidence", () => {
  const source = "Patient report. Collected: 03 Jun 2026. Albumin 4.5 g/dL.";

  it("accepts copied source text containing the complete calendar date", () => {
    expect(verifySpecimenDateEvidence(
      source,
      "2026-06-03",
      "Collected: 03 Jun 2026"
    )).toBe(true);
  });

  it("rejects hallucinated, incomplete, and ambiguous evidence", () => {
    expect(verifySpecimenDateEvidence(source, "2026-06-04", "Collected: 03 Jun 2026")).toBe(false);
    expect(verifySpecimenDateEvidence(source, "2026-06-03", "Patient report")).toBe(false);
    expect(verifySpecimenDateEvidence(source, "2026-06-03", "Collected: 03 June 2025")).toBe(false);
    expect(verifySpecimenDateEvidence("", "2026-06-03", "Collected: 03 Jun 2026")).toBe(false);
  });
});

describe("lab panel provenance", () => {
  it("accepts one consistent per-biomarker date with document evidence", () => {
    expect(resolveSingleSpecimenDate(false, "2026-06-03", [
      { takenAt: "2026-06-03", specimenDateEvidence: "Collected: 03 Jun 2026" },
      { takenAt: "2026-06-03", specimenDateEvidence: "Collected: 03 Jun 2026" },
    ])).toEqual({ date: "2026-06-03", evidence: "Collected: 03 Jun 2026" });
  });

  it("rejects mixed panels, top-level conflicts, and missing evidence", () => {
    expect(resolveSingleSpecimenDate(false, undefined, [
      { takenAt: "2026-06-03", specimenDateEvidence: "Panel A" },
      { takenAt: "2025-01-02", specimenDateEvidence: "Panel B" },
    ])).toBeNull();
    expect(resolveSingleSpecimenDate(false, "2026-06-04", [
      { takenAt: "2026-06-03", specimenDateEvidence: "Collected" },
    ])).toBeNull();
    expect(resolveSingleSpecimenDate(false, undefined, [
      { takenAt: "2026-06-03", specimenDateEvidence: "" },
    ])).toBeNull();
    expect(resolveSingleSpecimenDate(true, undefined, [
      { takenAt: "2026-06-03", specimenDateEvidence: "Collected" },
    ])).toBeNull();
  });
});
