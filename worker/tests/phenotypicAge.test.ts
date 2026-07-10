import { describe, expect, it } from "vitest";
import {
  PHENOTYPIC_AGE_MODEL_ID,
  PHENOTYPIC_AGE_MODEL_VERSION,
  computePhenotypicAge,
  normalizePhenotypicPanel,
} from "../src/health/phenotypic-age";
import { completedYearsAt, digestInputs, parseDateOfBirth } from "../src/tools/computeBiologicalAge";

const usPanel = [
  { name: "Albumin", value: 4.5, unit: "g/dL" },
  { name: "Creatinine", value: 0.9, unit: "mg/dL" },
  { name: "Fasting glucose", value: 90, unit: "mg/dL" },
  { name: "hs-CRP", value: 1, unit: "mg/L" },
  { name: "Lymphocytes", value: 30, unit: "%" },
  { name: "MCV", value: 90, unit: "fL" },
  { name: "RDW-CV", value: 13, unit: "%" },
  { name: "ALP", value: 70, unit: "U/L" },
  { name: "WBC", value: 6, unit: "x10^3/uL" },
];

describe("Levine clinical Phenotypic Age", () => {
  it("pins the published model identity and a golden calculation", () => {
    expect(PHENOTYPIC_AGE_MODEL_ID).toBe("levine-clinical-phenoage");
    expect(PHENOTYPIC_AGE_MODEL_VERSION).toBe(1);
    const normalized = normalizePhenotypicPanel(usPanel);
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;

    const age = computePhenotypicAge({
      chronologicalAgeYears: 42,
      ...normalized.panel.values,
    });
    // Golden output from the exact `orig=TRUE` coefficients published by the
    // independent BioAge toolkit, not the rounded supplement display values.
    expect(age).toBeCloseTo(34.6513124124, 8);
  });

  it("normalizes equivalent US and SI panels to the same values", () => {
    const siPanel = [
      { name: "Serum albumin", value: 45, unit: "g/L" },
      { name: "Serum creatinine", value: 79.56, unit: "umol/L" },
      { name: "Serum glucose", value: 90 / 18.0182, unit: "mmol/L" },
      { name: "C-reactive protein", value: 0.1, unit: "mg/dL" },
      { name: "Lymphocyte percentage", value: 30, unit: "percent" },
      { name: "Mean corpuscular volume", value: 90, unit: "fL" },
      { name: "Red cell distribution width", value: 13, unit: "pct" },
      { name: "Alkaline phosphatase", value: 70, unit: "IU/L" },
      { name: "White blood cell count", value: 6, unit: "10^9/L" },
    ];
    const us = normalizePhenotypicPanel(usPanel);
    const si = normalizePhenotypicPanel(siPanel);
    expect(us.ok).toBe(true);
    expect(si.ok).toBe(true);
    if (!us.ok || !si.ok) return;
    expect(si.panel.values).toEqual(us.panel.values);
  });

  it("fails closed for an incomplete panel or unsupported units", () => {
    const incomplete = normalizePhenotypicPanel(usPanel.filter((row) => row.name !== "hs-CRP"));
    expect(incomplete).toEqual({ ok: false, missingInputs: ["crp"] });

    const wrongUnit = normalizePhenotypicPanel(
      usPanel.map((row) => row.name === "Creatinine" ? { ...row, unit: "unknown" } : row)
    );
    expect(wrongUnit.ok).toBe(false);
    if (wrongUnit.ok) return;
    expect(wrongUnit.missingInputs).toContain("creatinine:unsupported_unit:unknown");
  });

  it("accepts common equivalent WBC units", () => {
    for (const unit of ["x10^3/uL", "10^9/L", "K/mm3", "thou/uL"]) {
      const result = normalizePhenotypicPanel(
        usPanel.map((row) => row.name === "WBC" ? { ...row, unit } : row)
      );
      expect(result.ok, unit).toBe(true);
      if (result.ok) expect(result.panel.values.wbcThousandsPerUl).toBe(6);
    }
  });

  it("rejects conflicting duplicate values instead of choosing by alias order", () => {
    const result = normalizePhenotypicPanel([
      ...usPanel,
      { name: "Serum albumin", value: 3.8, unit: "g/dL" },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missingInputs).toContain("albumin:ambiguous_values");
  });

  it("rejects ages outside the source cohort boundary and CRP zero", () => {
    expect(() => computePhenotypicAge({
      chronologicalAgeYears: 19,
      albuminGL: 45,
      creatinineUmolL: 80,
      glucoseMmolL: 5,
      crpMgDl: 0.1,
      lymphocytePercent: 30,
      mcvFl: 90,
      rdwPercent: 13,
      alkalinePhosphataseUL: 70,
      wbcThousandsPerUl: 6,
    })).toThrow("chronological_age_out_of_range");

    const zeroCrp = normalizePhenotypicPanel(
      usPanel.map((row) => row.name === "hs-CRP" ? { ...row, value: 0 } : row)
    );
    expect(zeroCrp.ok).toBe(false);
  });

  it("uses completed age at specimen collection, including the birthday boundary", () => {
    const dob = new Date("1984-07-11T00:00:00Z");
    expect(completedYearsAt(dob, Date.parse("2026-07-10T12:00:00Z"))).toBe(41);
    expect(completedYearsAt(dob, Date.parse("2026-07-11T00:00:00Z"))).toBe(42);
    expect(completedYearsAt(dob, Date.parse("1984-07-10T00:00:00Z"))).toBeNull();
  });

  it("parses a calendar birth date strictly and retains legacy ISO profiles", () => {
    expect(parseDateOfBirth('{"dateOfBirth":"1984-07-11"}')?.toISOString())
      .toBe("1984-07-11T00:00:00.000Z");
    expect(parseDateOfBirth('{"dateOfBirth":"1984-07-11T22:00:00.000Z"}')?.toISOString())
      .toBe("1984-07-11T00:00:00.000Z");
    expect(parseDateOfBirth('{"dateOfBirth":"1984-02-30"}')).toBeNull();
    expect(parseDateOfBirth('{"dateOfBirth":"not-a-date"}')).toBeNull();
  });

  it("produces deterministic input digests and changes them when evidence changes", async () => {
    const first = await digestInputs({ report: "r1", albumin: 45 });
    expect(first).toHaveLength(64);
    expect(await digestInputs({ report: "r1", albumin: 45 })).toBe(first);
    expect(await digestInputs({ report: "r1", albumin: 44 })).not.toBe(first);
  });
});
