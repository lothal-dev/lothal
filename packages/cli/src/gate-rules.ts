// The gate's decision as a pure function, so every rule has a test.
import { matchGlob } from "./config.ts";

export interface GateInput {
  isDraft: boolean;
  /** Each required check's conclusion, for example "SUCCESS". */
  checks: { name: string; conclusion: string }[];
  /** The latest review of the current head commit, if any. */
  review?: { verdict: "clean" | "flag"; findings: number };
  files: string[];
  changedLines: number;
  maxChangedLines: number;
  neverAuto: string[];
}

export interface GateDecision {
  pass: boolean;
  reasons: string[];
}

export function gateDecision(input: GateInput): GateDecision {
  const reasons: string[] = [];
  if (input.isDraft) reasons.push("The PR is a draft: the ready check failed.");
  if (input.checks.length === 0) reasons.push("No CI checks have reported.");
  for (const check of input.checks) {
    // Netlify and others report informational checks as neutral or skipped: those are fine.
    if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion))
      reasons.push(
        `CI check \`${check.name}\` is ${check.conclusion.toLowerCase() || "still running"}.`,
      );
  }
  if (!input.review) reasons.push("No review of the latest commit yet.");
  else if (input.review.verdict !== "clean") {
    reasons.push(`The review flagged it (${input.review.findings} finding(s)).`);
  }
  const protectedFiles = input.files.filter((f) => input.neverAuto.some((g) => matchGlob(f, g)));
  if (protectedFiles.length > 0) {
    reasons.push(
      `Touches files that never merge by themselves: ${protectedFiles.map((f) => `\`${f}\``).join(", ")}.`,
    );
  }
  if (input.changedLines > input.maxChangedLines) {
    reasons.push(
      `${input.changedLines} changed lines outside tests, over the ${input.maxChangedLines} limit.`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
