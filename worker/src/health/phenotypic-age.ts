/**
 * Levine clinical Phenotypic Age (2018), implemented from Supplement 1 and
 * cross-checked against the peer-reviewed BioAge toolkit's `orig=TRUE`
 * reference implementation (Kwon & Belsky, GeroScience 2021).
 * DOI: 10.18632/aging.101414
 *
 * This is not a wearable score and not DunedinPACE. It is only eligible when
 * chronological age plus all nine blood biomarkers are present in the same
 * lab report and can be converted to the exact published units.
 */

export const PHENOTYPIC_AGE_MODEL_ID = "levine-clinical-phenoage";
export const PHENOTYPIC_AGE_MODEL_VERSION = 1;

export type PhenotypicAgeMarker =
  | "albumin"
  | "creatinine"
  | "glucose"
  | "crp"
  | "lymphocytePercent"
  | "mcv"
  | "rdw"
  | "alkalinePhosphatase"
  | "wbc";

export const REQUIRED_PHENOTYPIC_AGE_MARKERS: PhenotypicAgeMarker[] = [
  "albumin",
  "creatinine",
  "glucose",
  "crp",
  "lymphocytePercent",
  "mcv",
  "rdw",
  "alkalinePhosphatase",
  "wbc",
];

export interface PhenotypicAgeInputs {
  chronologicalAgeYears: number;
  albuminGL: number;
  creatinineUmolL: number;
  glucoseMmolL: number;
  crpMgDl: number;
  lymphocytePercent: number;
  mcvFl: number;
  rdwPercent: number;
  alkalinePhosphataseUL: number;
  wbcThousandsPerUl: number;
}

export interface LabValue {
  name: string;
  value: number;
  unit: string;
}

export interface NormalizedPhenotypicPanel {
  values: Omit<PhenotypicAgeInputs, "chronologicalAgeYears">;
  evidence: Array<{
    marker: PhenotypicAgeMarker;
    sourceName: string;
    sourceValue: number;
    sourceUnit: string;
    normalizedValue: number;
    normalizedUnit: string;
  }>;
}

export type PanelNormalizationResult =
  | { ok: true; panel: NormalizedPhenotypicPanel }
  | { ok: false; missingInputs: string[] };

const MARKER_ALIASES: Record<PhenotypicAgeMarker, string[]> = {
  albumin: ["albumin", "serum albumin"],
  creatinine: ["creatinine", "serum creatinine"],
  glucose: ["glucose", "serum glucose", "fasting glucose", "glucose fasting"],
  crp: ["crp", "c reactive protein", "high sensitivity crp", "high sensitivity c reactive protein", "hs crp", "hscrp"],
  lymphocytePercent: ["lymphocyte", "lymphocytes", "lymphocyte percent", "lymphocytes percent", "lymphocyte percentage", "lymphocytes percentage"],
  mcv: ["mcv", "mean cell volume", "mean corpuscular volume"],
  rdw: ["rdw", "rdw cv", "red cell distribution width", "red blood cell distribution width"],
  alkalinePhosphatase: ["alp", "alk phos", "alkaline phosphatase"],
  wbc: ["wbc", "white blood cell count", "white blood cells", "leukocyte count"],
};

export function computePhenotypicAge(input: PhenotypicAgeInputs): number {
  validateInputs(input);
  const xb =
    -19.90667 -
    0.03359355 * input.albuminGL +
    0.009506491 * input.creatinineUmolL +
    0.1953192 * input.glucoseMmolL +
    0.09536762 * Math.log(input.crpMgDl) -
    0.01199984 * input.lymphocytePercent +
    0.02676401 * input.mcvFl +
    0.3306156 * input.rdwPercent +
    0.001868778 * input.alkalinePhosphataseUL +
    0.05542406 * input.wbcThousandsPerUl +
    0.08035356 * input.chronologicalAgeYears;

  const gamma = 0.007692696;
  const gompertzFactor = Math.expm1(120 * gamma) / gamma;
  // log(1 - mortalityRisk) is computed directly to avoid loss of precision.
  const logSurvival = -Math.exp(xb) * gompertzFactor;
  const age = 141.50225 + Math.log(-0.0055305 * logSurvival) / 0.090165;
  if (!Number.isFinite(age)) throw new Error("phenotypic_age_not_finite");
  return age;
}

export function normalizePhenotypicPanel(markers: LabValue[]): PanelNormalizationResult {
  const evidence: NormalizedPhenotypicPanel["evidence"] = [];
  const normalized = new Map<PhenotypicAgeMarker, number>();
  const missingInputs: string[] = [];

  for (const marker of REQUIRED_PHENOTYPIC_AGE_MARKERS) {
    const candidates = markers.filter((candidate) => matchesMarker(candidate.name, marker));
    if (candidates.length === 0) {
      missingInputs.push(marker);
      continue;
    }
    const convertedCandidates = candidates.flatMap((source) => {
      const converted = convertMarker(marker, source.value, source.unit);
      return converted ? [{ source, converted }] : [];
    });
    if (convertedCandidates.length === 0) {
      missingInputs.push(`${marker}:unsupported_unit:${candidates.map((item) => item.unit).join("|")}`);
      continue;
    }
    const first = convertedCandidates[0];
    const conflicting = convertedCandidates.some(({ converted }) =>
      Math.abs(converted.value - first.converted.value) > Math.max(1e-9, Math.abs(first.converted.value) * 0.001)
    );
    if (conflicting) {
      missingInputs.push(`${marker}:ambiguous_values`);
      continue;
    }
    const { source, converted } = first;
    normalized.set(marker, converted.value);
    evidence.push({
      marker,
      sourceName: source.name,
      sourceValue: source.value,
      sourceUnit: source.unit,
      normalizedValue: converted.value,
      normalizedUnit: converted.unit,
    });
  }

  if (missingInputs.length > 0) return { ok: false, missingInputs };
  return {
    ok: true,
    panel: {
      values: {
        albuminGL: normalized.get("albumin")!,
        creatinineUmolL: normalized.get("creatinine")!,
        glucoseMmolL: normalized.get("glucose")!,
        crpMgDl: normalized.get("crp")!,
        lymphocytePercent: normalized.get("lymphocytePercent")!,
        mcvFl: normalized.get("mcv")!,
        rdwPercent: normalized.get("rdw")!,
        alkalinePhosphataseUL: normalized.get("alkalinePhosphatase")!,
        wbcThousandsPerUl: normalized.get("wbc")!,
      },
      evidence,
    },
  };
}

function matchesMarker(name: string, marker: PhenotypicAgeMarker): boolean {
  const candidate = normalizeText(name);
  return MARKER_ALIASES[marker].some((alias) => candidate === normalizeText(alias));
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeUnit(value: string): string {
  return value
    .toLowerCase()
    .replace(/μ|µ/g, "u")
    .replace(/×|x/g, "")
    .replace(/³/g, "^3")
    .replace(/⁹/g, "^9")
    .replace(/cells?/g, "")
    .replace(/\bper\b/g, "/")
    .replace(/\s+/g, "");
}

function convertMarker(
  marker: PhenotypicAgeMarker,
  value: number,
  unit: string
): { value: number; unit: string } | null {
  if (!Number.isFinite(value)) return null;
  const u = normalizeUnit(unit);
  let result: { value: number; unit: string } | null = null;
  switch (marker) {
    case "albumin":
      if (["g/l", "g/liter"].includes(u)) result = { value, unit: "g/L" };
      if (["g/dl"].includes(u)) result = { value: value * 10, unit: "g/L" };
      break;
    case "creatinine":
      if (["umol/l", "umol/liter"].includes(u)) result = { value, unit: "umol/L" };
      if (["mg/dl"].includes(u)) result = { value: value * 88.4, unit: "umol/L" };
      break;
    case "glucose":
      if (["mmol/l", "mmol/liter"].includes(u)) result = { value, unit: "mmol/L" };
      if (["mg/dl"].includes(u)) result = { value: value / 18.0182, unit: "mmol/L" };
      break;
    case "crp":
      if (["mg/dl"].includes(u)) result = { value, unit: "mg/dL" };
      if (["mg/l", "mg/liter"].includes(u)) result = { value: value / 10, unit: "mg/dL" };
      break;
    case "lymphocytePercent":
    case "rdw":
      if (["%", "percent", "pct"].includes(u)) result = { value, unit: "%" };
      break;
    case "mcv":
      if (["fl"].includes(u)) result = { value, unit: "fL" };
      break;
    case "alkalinePhosphatase":
      if (["u/l", "iu/l"].includes(u)) result = { value, unit: "U/L" };
      break;
    case "wbc":
      if ([
        "10^3/ul", "10*3/ul", "10e3/ul", "k/ul", "thou/ul",
        "10^3/mm3", "10*3/mm3", "k/mm3",
        "10^9/l", "10*9/l", "10e9/l", "g/l",
      ].includes(u)) {
        result = { value, unit: "1000 cells/uL" };
      }
      break;
  }
  if (!result || !isPlausible(marker, result.value)) return null;
  return result;
}

function isPlausible(marker: PhenotypicAgeMarker, value: number): boolean {
  const bounds: Record<PhenotypicAgeMarker, [number, number]> = {
    albumin: [10, 70],
    creatinine: [10, 3000],
    glucose: [1, 50],
    crp: [0.0001, 100],
    lymphocytePercent: [0, 100],
    mcv: [40, 160],
    rdw: [5, 50],
    alkalinePhosphatase: [1, 3000],
    wbc: [0.1, 200],
  };
  const [minimum, maximum] = bounds[marker];
  return value >= minimum && value <= maximum;
}

function validateInputs(input: PhenotypicAgeInputs): void {
  if (
    !Number.isFinite(input.chronologicalAgeYears) ||
    input.chronologicalAgeYears < 20 ||
    input.chronologicalAgeYears > 120
  ) {
    throw new Error("chronological_age_out_of_range");
  }
  for (const [key, value] of Object.entries(input)) {
    if (key !== "chronologicalAgeYears" && (!Number.isFinite(value) || value <= 0)) {
      throw new Error(`invalid_phenotypic_age_input:${key}`);
    }
  }
}
