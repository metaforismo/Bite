export interface ClaimFinding {
  path: string;
  line: number;
  rule: string;
  text: string;
}

export function findProhibitedClaims(text: string, path?: string): ClaimFinding[];
export function verifyRepositoryClaims(): Promise<ClaimFinding[]>;
