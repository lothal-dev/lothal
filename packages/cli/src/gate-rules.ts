// The gate's decision as a pure function, so every rule has a test.
import { protectedFiles } from "./config.ts";

export interface GateInput {
  isDraft: boolean;
  /** Every check GitHub reports on the head commit, with its conclusion, for example "SUCCESS". */
  checks: { name: string; conclusion: string }[];
  /** The checks factory.yaml names: each must have run and passed. */
  requiredChecks: string[];
  /** The latest review of the current head commit, if any. */
  review?: { verdict: "clean" | "flag"; findings: number };
  /** The reviewers factory.yaml asks for. */
  requireReviews: string[];
  /** Every path the PR touches, including the old path of a renamed file. */
  files: string[];
  /** False when GitHub returned fewer files than the PR changes. */
  filesComplete: boolean;
  changedLines: number;
  maxChangedLines: number;
  neverAuto: string[];
}

export interface GateDecision {
  pass: boolean;
  reasons: string[];
}

/** A check from a reusable workflow is reported as "caller / name". */
export function isCheck(reported: string, wanted: string): boolean {
  return reported === wanted || reported.endsWith(` / ${wanted}`);
}

function state(conclusion: string): string {
  return conclusion ? conclusion.toLowerCase() : "still running";
}

export function gateDecision(input: GateInput): GateDecision {
  const reasons: string[] = [];
  if (input.isDraft) reasons.push("The PR is a draft: the ready check failed.");

  // Informational checks (Netlify's and others) report neutral or skipped, and a PR always has
  // some of those. Only a named check proves that the project's own CI ran.
  if (input.requiredChecks.length === 0) {
    reasons.push(
      "factory.yaml names no required checks (`gate.required_checks`), so the gate can't tell that CI ran.",
    );
  }
  for (const wanted of input.requiredChecks) {
    const reported = input.checks.filter((c) => isCheck(c.name, wanted));
    if (reported.length === 0) reasons.push(`Required check \`${wanted}\` hasn't run.`);
    for (const check of reported) {
      if (check.conclusion !== "SUCCESS")
        reasons.push(`Required check \`${check.name}\` is ${state(check.conclusion)}.`);
    }
  }
  for (const check of input.checks) {
    if (input.requiredChecks.some((wanted) => isCheck(check.name, wanted))) continue;
    if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion))
      reasons.push(`CI check \`${check.name}\` is ${state(check.conclusion)}.`);
  }

  if (!input.review) reasons.push("No review of the latest commit yet.");
  else if (input.review.verdict !== "clean") {
    reasons.push(`The review flagged it (${input.review.findings} finding(s)).`);
  }
  const unchecked = input.requireReviews.filter((reviewer) => reviewer !== "lightsout");
  if (unchecked.length > 0) {
    reasons.push(
      `factory.yaml asks for a review from ${unchecked.join(", ")}, which the gate can't check yet.`,
    );
  }

  if (!input.filesComplete) {
    reasons.push(
      "GitHub didn't return every changed file, so the gate can't see the whole change.",
    );
  }
  const touched = protectedFiles(input.files, input.neverAuto);
  if (touched.length > 0) {
    reasons.push(
      `Touches files that never merge by themselves: ${touched.map((f) => `\`${f}\``).join(", ")}.`,
    );
  }
  // Written so that a limit that isn't a number can never pass.
  if (!(input.changedLines <= input.maxChangedLines)) {
    reasons.push(
      `${input.changedLines} changed lines outside tests, over the ${input.maxChangedLines} limit.`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}
