import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SCAN_ROOTS = ["README.md", "docs", "worker/src", "Bite"];
const TEXT_EXTENSIONS = new Set([".md", ".ts", ".swift"]);

// These expressions target affirmative product claims. Negated limitations are
// deliberately allowed so honest product copy remains possible.
const PROHIBITED = [
  { id: "wearable-biological-age", expression: /(?:wearable|fitbit|sleep|hrv|steps).{0,80}(?:calculat(?:e|es|ed|ing)|predict(?:s|ed|ing)?|determin(?:e|es|ed|ing)).{0,50}biological age/i, predicate: /calculat(?:e|es|ed|ing)|predict(?:s|ed|ing)?|determin(?:e|es|ed|ing)/i },
  { id: "wearable-pace-of-aging", expression: /(?:wearable|fitbit|sleep|hrv|steps).{0,80}(?:calculat(?:e|es|ed|ing)|predict(?:s|ed|ing)?|determin(?:e|es|ed|ing)).{0,50}pace of aging/i, predicate: /calculat(?:e|es|ed|ing)|predict(?:s|ed|ing)?|determin(?:e|es|ed|ing)/i },
  { id: "longevity-outcome", expression: /(?:bite|fitbit|wearable|healthspan).{0,60}(?:slows? aging|adds? years|extends? (?:your )?life|predicts? lifespan)/i, predicate: /slows?|adds?|extends?|predicts?/i },
  { id: "unvalidated-recovery-number", expression: /(?:bite|our|your) recovery (?:score (?:is|of)|is)\s*\d+(?:\.\d+)?\s*%/i, predicate: /(?:is|of)\s*\d/i },
  { id: "device-diagnosis", expression: /(?:fitbit|wearable|bite).{0,60}(?:diagnos(?:e|es|ed|ing)|treats?|prevents?)\s+(?:a |your )?(?:disease|condition|illness)/i, predicate: /diagnos(?:e|es|ed|ing)|treats?|prevents?/i },
];

export function findProhibitedClaims(text, path = "<text>") {
  const findings = [];
  // Preserve character positions while allowing ordinary source wrapping.
  const searchable = text.replace(/[\r\n]/g, " ");
  for (const rule of PROHIBITED) {
    const expression = new RegExp(rule.expression.source, `${rule.expression.flags}g`);
    let match;
    while ((match = expression.exec(searchable)) !== null) {
      const index = match.index ?? 0;
      const predicateExpression = new RegExp(rule.predicate.source, `${rule.predicate.flags}g`);
      const predicate = [...match[0].matchAll(predicateExpression)].at(-1);
      const predicatePrefix = predicate ? match[0].slice(0, predicate.index) : "";
      const predicateNegated = /\b(?:(?:does|do|did|must)\s+not|can(?:not|'t)|never|not)\s*$/i.test(predicatePrefix);
      const claimPrefix = searchable.slice(Math.max(0, index - 64), index);
      const explicitClaimNegation = /\b(?:(?:must|does|do)\s+not|can(?:not|'t))\s+(?:claim|state|say|promise)\s+that\s+(?:a\s+)?$/i.test(claimPrefix);
      if (predicateNegated || explicitClaimNegation) {
        continue;
      }
      findings.push({
        path,
        line: text.slice(0, index).split(/\r?\n/).length,
        rule: rule.id,
        text: match[0].replace(/\s+/g, " ").trim(),
      });
    }
  }
  return findings;
}

async function filesUnder(path) {
  const absolute = join(ROOT, path);
  const stat = await import("node:fs/promises").then(({ stat }) => stat(absolute));
  if (stat.isFile()) return [absolute];
  const output = [];
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    if (["DerivedData", ".build", "node_modules"].includes(entry.name)) continue;
    const child = join(absolute, entry.name);
    if (entry.isDirectory()) output.push(...await filesUnder(relative(ROOT, child)));
    else if (TEXT_EXTENSIONS.has(extname(entry.name))) output.push(child);
  }
  return output;
}

export async function verifyRepositoryClaims() {
  const files = (await Promise.all(SCAN_ROOTS.map(filesUnder))).flat();
  const findings = [];
  for (const file of files) findings.push(...findProhibitedClaims(await readFile(file, "utf8"), relative(ROOT, file)));

  const trend = await readFile(join(ROOT, "worker/src/health/trend-eligibility.ts"), "utf8");
  for (const contract of ["compositeScore: null", "biologicalAge: null", "paceOfAging: null", "score: null", "no_validated_recovery_formula"]) {
    if (!trend.includes(contract)) findings.push({ path: "worker/src/health/trend-eligibility.ts", line: 0, rule: "missing-fail-closed-contract", text: contract });
  }
  const tool = await readFile(join(ROOT, "worker/src/tools/computeBiologicalAge.ts"), "utf8");
  for (const contract of [/nine required blood biomarkers/, /Wearable sleep, HRV, steps/, /not a wearable pace-of-aging score/]) {
    if (!contract.test(tool)) findings.push({ path: "worker/src/tools/computeBiologicalAge.ts", line: 0, rule: "missing-phenotypic-age-boundary", text: contract.source });
  }
  return findings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = await verifyRepositoryClaims();
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.path}:${finding.line} [${finding.rule}] ${finding.text}`);
    process.exitCode = 1;
  } else {
    console.log("Science claim and fail-closed algorithm contracts verified.");
  }
}
