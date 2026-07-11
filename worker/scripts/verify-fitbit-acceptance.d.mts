export interface AcceptanceCheck {
  id: string;
  status: "pending" | "passed";
  evidenceIds: string[];
  notes: string;
}

export interface AcceptanceRecord {
  schemaVersion: number;
  commitSha: string;
  completedAt: string;
  owner: string;
  environment: string;
  dataKind: string;
  checks: AcceptanceCheck[];
  evidence: Array<{ id: string; kind: string; path: string; sha256: string; bytes: number; capturedAt: string }>;
  [key: string]: unknown;
}

export const REQUIRED_CHECKS: readonly string[];
export function validateAcceptance(record: AcceptanceRecord, options?: { template?: boolean; expectedSha?: string }): string[];
export function verifyAcceptanceArtifacts(record: AcceptanceRecord, recordPath: string): Promise<string[]>;
