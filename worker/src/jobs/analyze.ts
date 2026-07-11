/**
 * Lab-document analysis pipeline.
 *
 *   1. Pull the encrypted bytes out of R2.
 *   2. Decrypt with the per-user AES-GCM key.
 *   3. Extract text:
 *        - PDF: best-effort string scan (Workers can't run pdfjs reliably).
 *        - image: hand the base64 image to the vision model and let it
 *          transcribe + structure in one pass.
 *   4. Hand the extracted text to a mid-tier pass with a strict JSON schema
 *      asking for biomarkers + a "discuss with clinician" summary.
 *   5. Persist `lab_reports` + `biomarkers` rows.
 *
 * The pipeline is intentionally synchronous — Cloudflare Workers don't have
 * background job queues by default, and lab parsing typically completes well
 * within the streaming chat-turn deadline (~30s end-to-end).
 */
import { and, eq } from "drizzle-orm";
import type { Env } from "../types";
import type { DB } from "../tools/types";
import { biomarkers as biomarkersTable, labReports } from "../db/schema";
import { DEFAULT_MODELS } from "../llm/router";
import type { LLMRouter } from "../llm/router";
import { z } from "zod";
import {
  decryptHealthFileObject,
} from "../health-file-security";
import { hasActiveDeletion } from "../privacy/barrier";

const BiomarkerSchema = z.object({
  name: z.string(),
  category: z.string(),
  value: z.number(),
  unit: z.string(),
  refLow: z.number().nullable().optional(),
  refHigh: z.number().nullable().optional(),
  status: z.enum(["in_range", "high", "low", "unknown"]).default("unknown"),
  takenAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  specimenDateEvidence: z.string().min(3).max(200),
});

const ParseSchema = z.object({
  title: z.string(),
  takenAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  hasMultiplePanels: z.boolean().default(false),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
  biomarkers: z.array(BiomarkerSchema),
});

export interface RunArgs {
  uid: string;
  fileId: string;
  r2Key: string;
  mimeType: string;
  env: Env;
  db: DB;
  llm: LLMRouter;
  title?: string;
  onThinking?: (
    label: string,
    status: "running" | "done" | "failed",
    id?: string
  ) => void;
}

export interface RunResult {
  labReportId: string;
  summary?: string;
}

const SYSTEM_PROMPT = `You parse clinical lab documents into structured biomarker rows.
Return ONLY a JSON object matching the schema. Be conservative:
- mark a biomarker "in_range" only if the value sits inside [refLow, refHigh],
- otherwise "high" or "low" relative to the listed reference range,
- "unknown" if no reference range is on the document.
Use YYYY-MM-DD only for dates. Copy a short date label/value into specimenDateEvidence for every biomarker.
Set hasMultiplePanels=true when results come from more than one specimen date; never merge historical panels.
Always include the strings "Not a diagnosis" and "Discuss with clinician" in the summary field.`;

export async function runLabAnalysis(args: RunArgs): Promise<RunResult> {
  const { uid, fileId, r2Key, mimeType, env, db, llm, onThinking } = args;
  const labReportId = crypto.randomUUID();
  const now = Date.now();

  if (await hasActiveDeletion(env, uid)) {
    throw new Error("account_deletion_in_progress");
  }

  await db.insert(labReports).values({
    id: labReportId,
    firebaseUid: uid,
    fileId,
    title: args.title ?? "Lab report",
    takenAt: now,
    sourceUrl: r2Key,
    confidence: 0,
    status: "extracting",
    createdAt: now,
  });

  // 1. Pull from R2.
  onThinking?.("Reading the lab document", "running", "lab.fetch");
  const obj = await env.FILES.get(r2Key);
  if (!obj) {
    await markFailed(db, uid, labReportId, "file_missing");
    throw new Error("file_missing");
  }
  // 2. Decrypt.
  let plaintext: Uint8Array;
  try {
    plaintext = await decryptHealthFileObject({
      object: obj,
      uid,
      fileId,
      mimeType,
      currentKey: env.FILE_ENCRYPTION_MASTER_KEY,
      currentKeyId: env.FILE_ENCRYPTION_KEY_ID,
      previousKey: env.FILE_ENCRYPTION_PREVIOUS_MASTER_KEY,
      previousKeyId: env.FILE_ENCRYPTION_PREVIOUS_KEY_ID,
    });
  } catch (error) {
    const reason = (error as Error).message || "file_decryption_failed";
    await markFailed(db, uid, labReportId, reason);
    throw new Error(reason);
  }
  onThinking?.("Reading the lab document", "done", "lab.fetch");

  // 3. Extract.
  onThinking?.("Extracting text", "running", "lab.extract");
  const isPdf = mimeType.includes("pdf");
  const isImage = mimeType.startsWith("image/");
  let extractedText = "";
  let useVisionDirect = false;
  let imageBase64: string | undefined;

  if (isPdf) {
    extractedText = scanPdfStrings(plaintext);
    if (extractedText.length < 80) {
      // Likely scanned PDF — fall back to vision.
      useVisionDirect = true;
      imageBase64 = bytesToBase64(plaintext);
    }
  } else if (isImage) {
    useVisionDirect = true;
    imageBase64 = bytesToBase64(plaintext);
  } else {
    extractedText = new TextDecoder().decode(plaintext);
  }
  onThinking?.("Extracting text", "done", "lab.extract");

  // 4. Structure with the LLM.
  onThinking?.("Identifying biomarkers", "running", "lab.identify");
  await db
    .update(labReports)
    .set({ status: "parsing" })
    .where(and(eq(labReports.id, labReportId), eq(labReports.firebaseUid, uid)));

  const userMessage = useVisionDirect
    ? `Here is a lab document image (mime: ${mimeType}). Extract every biomarker you can read. Image (base64, ${mimeType}):\n${imageBase64?.slice(0, 200_000)}`
    : `Lab document text:\n\n${extractedText.slice(0, 60_000)}`;

  const parsed = await llm.chat({
    cheap: false,
    vision: useVisionDirect,
    model: useVisionDirect ? undefined : DEFAULT_MODELS.mid,
    temperature: 0,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `${userMessage}\n\nReturn JSON of shape:\n${JSON.stringify(
          {
            title: "string",
            takenAt: "YYYY-MM-DD specimen date (optional only when truly absent)",
            hasMultiplePanels: "boolean; true if the document contains results from more than one specimen date",
            confidence: "0..1",
            summary: "string with 'Not a diagnosis' and 'Discuss with clinician'",
            biomarkers: [
              {
                name: "string",
                category: "Lipids|Inflammation|Metabolic|Hematology|Hormones|Other",
                value: 0,
                unit: "string",
                refLow: 0,
                refHigh: 0,
                status: "in_range|high|low|unknown",
                takenAt: "YYYY-MM-DD specimen date for this result",
                specimenDateEvidence: "short label/value copied from the document",
              },
            ],
          },
          null,
          2
        )}`,
      },
    ],
  });

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(extractFirstJsonObject(parsed.content));
  } catch (err) {
    await markFailed(db, uid, labReportId, `llm_parse_failed: ${(err as Error).message}`);
    throw err;
  }
  const validated = ParseSchema.safeParse(parsedJson);
  if (!validated.success) {
    await markFailed(db, uid, labReportId, "schema_mismatch");
    throw new Error("schema_mismatch");
  }
  const specimen = resolveSingleSpecimenDate(
    validated.data.hasMultiplePanels,
    validated.data.takenAt,
    validated.data.biomarkers
  );
  if (!specimen) {
    await markFailed(db, uid, labReportId, "multiple_lab_panels_not_supported");
    throw new Error("multiple_lab_panels_not_supported");
  }
  onThinking?.("Identifying biomarkers", "done", "lab.identify");

  // 5. Persist.
  if (await hasActiveDeletion(env, uid)) {
    throw new Error("account_deletion_in_progress");
  }
  onThinking?.("Saving biomarkers", "running", "lab.save");
  const specimenTakenAt = parseSpecimenDate(specimen.date, now);
  if (specimenTakenAt === null) {
    await markFailed(db, uid, labReportId, "invalid_specimen_date");
    throw new Error("invalid_specimen_date");
  }
  const specimenDateEvidence = specimen.evidence;
  const specimenDateVerified = !useVisionDirect && verifySpecimenDateEvidence(
    extractedText,
    specimen.date,
    specimenDateEvidence
  );
  const persistedTakenAt = specimenDateVerified ? specimenTakenAt : now;
  await db
    .update(labReports)
    .set({
      title: validated.data.title || (args.title ?? "Lab report"),
      takenAt: persistedTakenAt,
      specimenDateKnown: specimenDateVerified,
      specimenDateEvidence: specimenDateVerified ? specimenDateEvidence : null,
      confidence: validated.data.confidence,
      status: "ready",
    })
    .where(and(eq(labReports.id, labReportId), eq(labReports.firebaseUid, uid)));

  for (const m of validated.data.biomarkers) {
    await db.insert(biomarkersTable).values({
      id: crypto.randomUUID(),
      firebaseUid: uid,
      labReportId,
      name: m.name,
      category: m.category,
      value: m.value,
      unit: m.unit,
      refLow: m.refLow ?? null,
      refHigh: m.refHigh ?? null,
      status: m.status,
      takenAt: persistedTakenAt,
    });
  }
  onThinking?.("Saving biomarkers", "done", "lab.save");

  const provenanceNote = specimenDateVerified
    ? ""
    : " Specimen date was not source-verified, so this report is excluded from Phenotypic Age.";
  return { labReportId, summary: validated.data.summary + provenanceNote };
}

export function parseSpecimenDate(value: string | undefined, now: number): number | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = Date.UTC(year, month - 1, day);
  const parsedDate = new Date(parsed);
  if (
    parsedDate.getUTCFullYear() !== year ||
    parsedDate.getUTCMonth() !== month - 1 ||
    parsedDate.getUTCDate() !== day
  ) return null;
  const minimum = Date.UTC(1900, 0, 1);
  const maximum = now + 24 * 60 * 60 * 1000;
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

export function resolveSingleSpecimenDate(
  hasMultiplePanels: boolean,
  topLevelDate: string | undefined,
  biomarkers: Array<{ takenAt: string; specimenDateEvidence: string }>
): { date: string; evidence: string } | null {
  if (hasMultiplePanels || biomarkers.length === 0) return null;
  const markerDates = new Set(biomarkers.map((marker) => marker.takenAt));
  if (markerDates.size !== 1) return null;
  const date = [...markerDates][0];
  if (topLevelDate !== undefined && topLevelDate !== date) return null;
  const evidence = [...new Set(
    biomarkers.map((marker) => marker.specimenDateEvidence.trim()).filter(Boolean)
  )].join(" | ");
  return evidence.length >= 3 ? { date, evidence } : null;
}

export function verifySpecimenDateEvidence(
  sourceText: string,
  isoDate: string,
  joinedEvidence: string
): boolean {
  if (!sourceText.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const [yearRaw, monthRaw, dayRaw] = isoDate.split("-");
  const monthIndex = Number(monthRaw) - 1;
  const monthNames = [
    ["jan", "january"], ["feb", "february"], ["mar", "march"],
    ["apr", "april"], ["may"], ["jun", "june"], ["jul", "july"],
    ["aug", "august"], ["sep", "sept", "september"],
    ["oct", "october"], ["nov", "november"], ["dec", "december"],
  ][monthIndex] ?? [];
  const source = normalizeEvidenceText(sourceText);
  const evidenceItems = joinedEvidence.split(" | ").map(normalizeEvidenceText).filter(Boolean);
  if (evidenceItems.length === 0) return false;

  return evidenceItems.every((evidence) => {
    if (!source.includes(evidence)) return false;
    const tokens = new Set(evidence.split(" "));
    const hasYear = tokens.has(yearRaw);
    const hasDay = tokens.has(dayRaw) || tokens.has(String(Number(dayRaw)));
    const hasMonth = tokens.has(monthRaw) ||
      tokens.has(String(Number(monthRaw))) ||
      monthNames.some((name) => tokens.has(name));
    return hasYear && hasMonth && hasDay;
  });
}

function normalizeEvidenceText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function scanPdfStrings(bytes: Uint8Array): string {
  // A pragmatic ASCII scan over a PDF's body. Handles text that's stored as
  // literal strings inside `(...)` or `[...]` text-show operators. Misses
  // CID-encoded fonts and image-only PDFs (those route to vision instead).
  const decoded = new TextDecoder("latin1").decode(bytes);
  const matches = decoded.match(/\(([^()\\]{2,})\)/g) ?? [];
  const stringContent = matches
    .map((m) => m.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, ""))
    .filter((s) => /[A-Za-z]/.test(s))
    .join(" ");
  return stringContent;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  // btoa is available in Workers.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (globalThis as any).btoa(binary);
}

function extractFirstJsonObject(content: string): string {
  // Models sometimes wrap output in ```json fences.
  const fence = content.match(/```json\s*([\s\S]*?)```/);
  if (fence) return fence[1];
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start >= 0 && end > start) return content.slice(start, end + 1);
  return content;
}

async function markFailed(db: DB, uid: string, labReportId: string, reason: string) {
  await db
    .update(labReports)
    .set({ status: "failed", errorMessage: reason })
    .where(and(eq(labReports.id, labReportId), eq(labReports.firebaseUid, uid)));
}
