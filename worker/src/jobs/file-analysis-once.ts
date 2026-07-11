import { and, eq, lt, or } from "drizzle-orm";
import { files } from "../db/schema";
import type { Env } from "../types";
import type { LLMRouter } from "../llm/router";
import type { DB } from "../tools/types";
import { runLabAnalysis } from "./analyze";
import { hasActiveDeletion } from "../privacy/barrier";

const STALE_ANALYSIS_CLAIM_MS = 5 * 60 * 1000;

export type FileAnalysisOutcome =
  | { status: "ready"; labReportId: string; summary?: string }
  | { status: "analyzing" };

/**
 * Idempotent, fenced entry point shared by the REST route and Coach tool.
 * Only one worker may spend an LLM call for a file at a time. A stale worker
 * cannot publish its report ID over a newer claim.
 */
export async function analyzeStoredFileOnce(args: {
  uid: string;
  fileId: string;
  env: Env;
  db: DB;
  llm: LLMRouter;
  title?: string;
  onThinking?: (
    label: string,
    status: "running" | "done" | "failed",
    id?: string
  ) => void;
}): Promise<FileAnalysisOutcome> {
  if (await hasActiveDeletion(args.env, args.uid)) {
    throw new Error("account_deletion_in_progress");
  }
  const row = (
    await args.db
      .select()
      .from(files)
      .where(and(eq(files.id, args.fileId), eq(files.firebaseUid, args.uid)))
      .limit(1)
  )[0];
  if (!row) throw new Error("file_not_found_or_unauthorized");
  if (row.uploadState !== "stored") throw new Error("file_not_ready");
  if (row.analysisState === "ready" && row.analysisLabReportId) {
    return { status: "ready", labReportId: row.analysisLabReportId };
  }

  const startedAt = Date.now();
  const claimToken = crypto.randomUUID();
  const claimed = await args.db
    .update(files)
    .set({ analysisState: "analyzing", analysisStartedAt: startedAt, analysisClaimToken: claimToken })
    .where(
      and(
        eq(files.id, args.fileId),
        eq(files.firebaseUid, args.uid),
        or(
          eq(files.analysisState, "idle"),
          eq(files.analysisState, "failed"),
          and(
            eq(files.analysisState, "analyzing"),
            lt(files.analysisStartedAt, startedAt - STALE_ANALYSIS_CLAIM_MS)
          )
        )
      )
    )
    .returning({ id: files.id });
  if (claimed.length !== 1) return { status: "analyzing" };

  try {
    const result = await runLabAnalysis({
      uid: args.uid,
      fileId: args.fileId,
      r2Key: row.r2Key,
      mimeType: row.mimeType,
      env: args.env,
      db: args.db,
      llm: args.llm,
      title: args.title,
      onThinking: args.onThinking,
    });
    if (await hasActiveDeletion(args.env, args.uid)) {
      throw new Error("account_deletion_in_progress");
    }
    const finalized = await args.db
      .update(files)
      .set({
        analysisState: "ready",
        analysisStartedAt: null,
        analysisClaimToken: null,
        analysisLabReportId: result.labReportId,
      })
      .where(
        and(
          eq(files.id, args.fileId),
          eq(files.firebaseUid, args.uid),
          eq(files.analysisClaimToken, claimToken)
        )
      )
      .returning({ id: files.id });
    return finalized.length === 1
      ? { status: "ready", labReportId: result.labReportId, summary: result.summary }
      : { status: "analyzing" };
  } catch (error) {
    await args.db
      .update(files)
      .set({ analysisState: "failed", analysisStartedAt: null, analysisClaimToken: null })
      .where(
        and(
          eq(files.id, args.fileId),
          eq(files.firebaseUid, args.uid),
          eq(files.analysisClaimToken, claimToken)
        )
      );
    throw error;
  }
}
