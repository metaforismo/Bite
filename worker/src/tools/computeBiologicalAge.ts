import { and, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import {
  biomarkers as biomarkersTbl,
  bioAgeSnapshots,
  labReports,
  users,
} from "../db/schema";
import {
  PHENOTYPIC_AGE_MODEL_ID,
  PHENOTYPIC_AGE_MODEL_VERSION,
  computePhenotypicAge,
  normalizePhenotypicPanel,
  type LabValue,
} from "../health/phenotypic-age";
import { defineTool } from "./types";

const EmptyBreakdown = z.object({
  sleep: z.array(z.never()),
  activity: z.array(z.never()),
  fitness: z.array(z.never()),
  lifestyle: z.array(z.never()),
  blood: z.array(z.never()),
});

const Evidence = z.object({
  marker: z.string(),
  sourceName: z.string(),
  sourceValue: z.number(),
  sourceUnit: z.string(),
  normalizedValue: z.number(),
  normalizedUnit: z.string(),
});

const ReadyOutput = z.object({
  status: z.literal("ready"),
  artifactId: z.string(),
  modelId: z.literal(PHENOTYPIC_AGE_MODEL_ID),
  modelVersion: z.literal(PHENOTYPIC_AGE_MODEL_VERSION),
  chronologicalAge: z.number().int(),
  phenotypicAge: z.number(),
  dataCoverage: z.literal(1),
  labReportId: z.string(),
  labTakenAt: z.number(),
  evidence: z.array(Evidence).length(9),
  breakdown: EmptyBreakdown,
  computedAt: z.number(),
  cached: z.boolean(),
});

const InsufficientOutput = z.object({
  status: z.literal("insufficient_data"),
  modelId: z.literal(PHENOTYPIC_AGE_MODEL_ID),
  modelVersion: z.literal(PHENOTYPIC_AGE_MODEL_VERSION),
  reason: z.string(),
  missingInputs: z.array(z.string()),
  computedAt: z.number(),
  cached: z.literal(false),
});

const Output = z.discriminatedUnion("status", [ReadyOutput, InsufficientOutput]);
const EMPTY_BREAKDOWN: z.infer<typeof EmptyBreakdown> = {
  sleep: [], activity: [], fitness: [], lifestyle: [], blood: [],
};

interface StoredEvidence {
  labTakenAt: number;
  evidence: Array<{
    marker: string;
    sourceName: string;
    sourceValue: number;
    sourceUnit: string;
    normalizedValue: number;
    normalizedUnit: string;
  }>;
}

export const computeBiologicalAgeTool = defineTool({
  name: "computeBiologicalAge",
  description:
    "Compute the published Levine clinical Phenotypic Age only when chronological age and all " +
    "nine required blood biomarkers are available from one lab report in supported units. " +
    "Wearable sleep, HRV, steps, food logging, and recovery are intentionally excluded. Returns " +
    "insufficient_data instead of guessing when the panel is incomplete. This is not DunedinPACE, " +
    "not a diagnosis, and not a wearable pace-of-aging score.",
  input: z.object({ refresh: z.boolean().default(false) }).strict(),
  output: Output,
  parameters: {
    type: "object",
    properties: {
      refresh: {
        type: "boolean",
        description: "Re-scan the newest eligible panel; an identical immutable input digest is always reused",
      },
    },
    additionalProperties: false,
  },
  async run(args, ctx): Promise<z.infer<typeof Output>> {
    const now = Date.now();
    const profileRow = (
      await ctx.db
        .select({ profileJSON: users.profileJSON })
        .from(users)
        .where(eq(users.firebaseUid, ctx.uid))
        .limit(1)
    )[0];
    const dateOfBirth = parseDateOfBirth(profileRow?.profileJSON);
    if (dateOfBirth === null) {
      return insufficient(now, ["dateOfBirth"], "A date of birth from onboarding is required to calculate age at specimen collection.");
    }

    const rows = await ctx.db
      .select({
        labReportId: biomarkersTbl.labReportId,
        name: biomarkersTbl.name,
        value: biomarkersTbl.value,
        unit: biomarkersTbl.unit,
        takenAt: labReports.takenAt,
        reportConfidence: labReports.confidence,
      })
      .from(biomarkersTbl)
      .innerJoin(
        labReports,
        and(
          eq(biomarkersTbl.labReportId, labReports.id),
          eq(biomarkersTbl.firebaseUid, labReports.firebaseUid)
        )
      )
      .where(
        and(
          eq(biomarkersTbl.firebaseUid, ctx.uid),
          eq(labReports.specimenDateKnown, true),
          isNotNull(labReports.specimenDateEvidence),
          eq(labReports.status, "ready")
        )
      )
      .orderBy(desc(labReports.takenAt));
    const groups = groupByLabReport(rows);
    let bestMissing: string[] = [];

    if (groups.length === 0) {
      const undated = await ctx.db
        .select({ id: labReports.id })
        .from(labReports)
        .where(
          and(
            eq(labReports.firebaseUid, ctx.uid),
            eq(labReports.status, "ready"),
            eq(labReports.specimenDateKnown, false)
          )
        )
        .limit(1);
      if (undated.length > 0) {
        return insufficient(
          now,
          ["verifiedSpecimenDate"],
          "This report's specimen date could not be verified against source text. Upload a text-based PDF with a clear collection date; image-only reports are not eligible yet."
        );
      }
    }

    for (const group of groups) {
      if ((group.reportConfidence ?? 0) < 0.8) {
        bestMissing = ["labExtractionConfidenceBelow0.8"];
        continue;
      }
      const normalized = normalizePhenotypicPanel(group.markers);
      if (!normalized.ok) {
        if (bestMissing.length === 0 || normalized.missingInputs.length < bestMissing.length) {
          bestMissing = normalized.missingInputs;
        }
        continue;
      }

      const chronologicalAge = completedYearsAt(dateOfBirth, group.takenAt);
      if (chronologicalAge === null) {
        bestMissing = ["ageAtSpecimenCollection"];
        continue;
      }

      const inputDigest = await digestInputs({
        dateOfBirth: dateOfBirth.toISOString().slice(0, 10),
        chronologicalAge,
        labReportId: group.labReportId,
        labTakenAt: group.takenAt,
        evidence: normalized.panel.evidence,
      });
      const cachedRows = await ctx.db
        .select()
        .from(bioAgeSnapshots)
        .where(
          and(
            eq(bioAgeSnapshots.firebaseUid, ctx.uid),
            eq(bioAgeSnapshots.modelId, PHENOTYPIC_AGE_MODEL_ID),
            eq(bioAgeSnapshots.modelVersion, PHENOTYPIC_AGE_MODEL_VERSION),
            eq(bioAgeSnapshots.inputDigest, inputDigest)
          )
        )
        .orderBy(desc(bioAgeSnapshots.computedAt))
        .limit(1);

      // The panel, model version, DOB-derived age, and normalized evidence are
      // immutable in this digest. Reuse indefinitely; a new measurement or
      // profile correction produces a different digest automatically.
      if (cachedRows[0]) {
        const cached = cachedRows[0];
        const stored = parseStoredEvidence(cached.breakdownJSON);
        if (stored && cached.sourceLabReportId) {
          const artifactId = emitPhenotypicAgeArtifact(
            ctx,
            cached.biologicalAge,
            cached.chronologicalAge,
            cached.sourceLabReportId,
            stored.labTakenAt,
            cached.computedAt,
            inputDigest
          );
          return {
            status: "ready",
            artifactId,
            modelId: PHENOTYPIC_AGE_MODEL_ID,
            modelVersion: PHENOTYPIC_AGE_MODEL_VERSION,
            chronologicalAge: cached.chronologicalAge,
            phenotypicAge: cached.biologicalAge,
            dataCoverage: 1,
            labReportId: cached.sourceLabReportId,
            labTakenAt: stored.labTakenAt,
            evidence: stored.evidence,
            breakdown: EMPTY_BREAKDOWN,
            computedAt: cached.computedAt,
            cached: true,
          };
        }
      }

      const phenotypicAge = computePhenotypicAge({
        chronologicalAgeYears: chronologicalAge,
        ...normalized.panel.values,
      });
      const storedEvidence = {
        labTakenAt: group.takenAt,
        evidence: normalized.panel.evidence,
      };
      await ctx.db
        .insert(bioAgeSnapshots)
        .values({
          id: crypto.randomUUID(),
          firebaseUid: ctx.uid,
          computedAt: now,
          chronologicalAge,
          biologicalAge: phenotypicAge,
          // Retained for schema compatibility; this is input coverage, not
          // statistical confidence or clinical certainty.
          confidence: 1,
          breakdownJSON: JSON.stringify(storedEvidence),
          modelId: PHENOTYPIC_AGE_MODEL_ID,
          modelVersion: PHENOTYPIC_AGE_MODEL_VERSION,
          sourceLabReportId: group.labReportId,
          inputDigest,
        })
        .onConflictDoNothing();

      // A concurrent identical request may have won the unique-digest insert.
      // Project the authoritative persisted timestamp so clients do not create
      // a second local trend point for the same specimen.
      const persisted = (
        await ctx.db
          .select()
          .from(bioAgeSnapshots)
          .where(
            and(
              eq(bioAgeSnapshots.firebaseUid, ctx.uid),
              eq(bioAgeSnapshots.modelId, PHENOTYPIC_AGE_MODEL_ID),
              eq(bioAgeSnapshots.modelVersion, PHENOTYPIC_AGE_MODEL_VERSION),
              eq(bioAgeSnapshots.inputDigest, inputDigest)
            )
          )
          .limit(1)
      )[0];
      const authoritativeComputedAt = persisted?.computedAt ?? now;

      const artifactId = emitPhenotypicAgeArtifact(
        ctx,
        phenotypicAge,
        chronologicalAge,
        group.labReportId,
        group.takenAt,
        authoritativeComputedAt,
        inputDigest
      );
      return {
        status: "ready" as const,
        artifactId,
        modelId: PHENOTYPIC_AGE_MODEL_ID,
        modelVersion: PHENOTYPIC_AGE_MODEL_VERSION,
        chronologicalAge,
        phenotypicAge,
        dataCoverage: 1 as const,
        labReportId: group.labReportId,
        labTakenAt: group.takenAt,
        evidence: normalized.panel.evidence,
        breakdown: EMPTY_BREAKDOWN,
        computedAt: authoritativeComputedAt,
        cached: false,
      };
    }

    return insufficient(
      now,
      bestMissing.length > 0 ? bestMissing : ["completeLabPanel"],
      "Phenotypic Age requires all nine published biomarkers from the same lab report."
    );
  },
});

export function parseDateOfBirth(profileJSON: string | null | undefined): Date | null {
  if (!profileJSON) return null;
  try {
    const raw = (JSON.parse(profileJSON) as { dateOfBirth?: unknown }).dateOfBirth;
    if (typeof raw !== "string") return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(raw);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) return null;
    return date;
  } catch {
    return null;
  }
}

function groupByLabReport(
  rows: Array<{
    labReportId: string;
    name: string;
    value: number;
    unit: string;
    takenAt: number;
    reportConfidence: number | null;
  }>
): Array<{ labReportId: string; takenAt: number; reportConfidence: number | null; markers: LabValue[] }> {
  const groups = new Map<string, { labReportId: string; takenAt: number; reportConfidence: number | null; markers: LabValue[] }>();
  for (const row of rows) {
    const group = groups.get(row.labReportId) ?? {
      labReportId: row.labReportId,
      takenAt: row.takenAt,
      reportConfidence: row.reportConfidence,
      markers: [],
    };
    group.takenAt = Math.max(group.takenAt, row.takenAt);
    group.markers.push({ name: row.name, value: row.value, unit: row.unit });
    groups.set(row.labReportId, group);
  }
  return [...groups.values()].sort((a, b) => b.takenAt - a.takenAt);
}

export function completedYearsAt(dateOfBirth: Date, timestamp: number): number | null {
  const at = new Date(timestamp);
  if (!Number.isFinite(at.getTime()) || dateOfBirth > at) return null;
  let years = at.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const birthdayNotReached =
    at.getUTCMonth() < dateOfBirth.getUTCMonth() ||
    (at.getUTCMonth() === dateOfBirth.getUTCMonth() && at.getUTCDate() < dateOfBirth.getUTCDate());
  if (birthdayNotReached) years -= 1;
  return years >= 20 && years <= 120 ? years : null;
}

export async function digestInputs(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function insufficient(
  now: number,
  missingInputs: string[],
  reason: string
): z.infer<typeof InsufficientOutput> {
  return {
    status: "insufficient_data" as const,
    modelId: PHENOTYPIC_AGE_MODEL_ID,
    modelVersion: PHENOTYPIC_AGE_MODEL_VERSION,
    reason,
    missingInputs,
    computedAt: now,
    cached: false as const,
  };
}

function emitPhenotypicAgeArtifact(
  ctx: import("./types").ToolContext,
  phenotypicAge: number,
  chronologicalAge: number,
  labReportId: string,
  labTakenAt: number,
  computedAt: number,
  inputDigest: string
): string {
  const artifactId = crypto.randomUUID();
  ctx.emit.artifact({
    id: artifactId,
    type: "phenotypic_age",
    payload: {
      title: "Phenotypic age",
      value: Math.round(phenotypicAge * 10) / 10,
      chronologicalAge,
      unit: "years",
      dataCoverage: 1,
      modelLabel: "Levine clinical PhenoAge (2018)",
      modelId: PHENOTYPIC_AGE_MODEL_ID,
      modelVersion: PHENOTYPIC_AGE_MODEL_VERSION,
      labReportId,
      labTakenAt,
      computedAt,
      inputDigest,
      disclaimer: "Clinical risk estimate, not a diagnosis or wearable pace-of-aging score.",
    },
    version: PHENOTYPIC_AGE_MODEL_VERSION,
  });
  return artifactId;
}

function parseStoredEvidence(value: string): StoredEvidence | null {
  try {
    const parsed = JSON.parse(value) as { labTakenAt?: unknown; evidence?: unknown };
    if (typeof parsed.labTakenAt !== "number" || !Array.isArray(parsed.evidence) || parsed.evidence.length !== 9) {
      return null;
    }
    return parsed as StoredEvidence;
  } catch {
    return null;
  }
}
