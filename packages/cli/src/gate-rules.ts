// The gate's decision as a pure function, so every rule has a test.
import { protectedFiles } from "./config.ts";
import type { ReviewVerdict } from "./review-format.ts";

export interface GateInput {
  isDraft: boolean;
  /** Every check GitHub reports on the head commit, with its conclusion, for example "SUCCESS". */
  checks: { name: string; conclusion: string }[];
  /** The checks factory.yaml names: each must have run and passed. */
  requiredChecks: string[];
  /** The latest review of the current head commit, if any. */
  review?: ReviewVerdict;
  /** The reviewers factory.yaml asks for. */
  requireReviews: string[];
  /** Every path the PR touches, including the old path of a renamed file. */
  files: string[];
  /** False when GitHub returned fewer files than the PR changes. */
  filesComplete: boolean;
  changedLines: number;
  maxChangedLines: number;
  neverAuto: string[];
  /** People with write access who asked for changes and haven't approved since. */
  peopleWaiting?: string[];
  /** People with write access who approved the current head commit. */
  approvedBy?: string[];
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

  // A person with write access approved this exact commit: they have looked, so the rules that
  // only exist to get a person to look (protected files, size, their own change requests) are met.
  // CI and the lothal review still have to pass.
  const approved = (input.approvedBy ?? []).length > 0;
  if (!approved && input.peopleWaiting && input.peopleWaiting.length > 0) {
    reasons.push(
      `${input.peopleWaiting.join(", ")} asked for changes: the PR merges once they approve it.`,
    );
  }
  if (!input.review) reasons.push("No review of the latest commit yet.");
  else if (input.review.verdict !== "clean") reasons.push(flagged(input.review));
  const unchecked = input.requireReviews.filter((reviewer) => reviewer !== "lothal");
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
  if (touched.length > 0 && !approved) {
    reasons.push(
      `Touches files that never merge by themselves: ${touched.map((f) => `\`${f}\``).join(", ")}.`,
    );
  }
  // Written so that a limit that isn't a number can never pass.
  if (!approved && !(input.changedLines <= input.maxChangedLines)) {
    reasons.push(
      `${input.changedLines} changed lines outside tests, over the ${input.maxChangedLines} limit.`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}

/** Why the review flagged the change, in the words a person reads on the PR. */
export function flagged(review: ReviewVerdict): string {
  if (review.blocking === undefined || review.unmet === undefined)
    return `The review flagged it (${review.findings} finding(s)).`;
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const parts: string[] = [];
  if (review.blocking > 0) parts.push(count(review.blocking, "finding"));
  if (review.unmet > 0) parts.push(`${count(review.unmet, "Done-when line")} it couldn't find met`);
  if (parts.length === 0)
    parts.push("it touches the gate's own files, or the issue has no Done-when lines");
  return `The review flagged it: ${parts.join(", ")}.`;
}

export interface CommitCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface CommitStatus {
  context: string;
  state: string;
}

/**
 * Every check on the PR's head commit, by name. The PR's own rollup misses checks from runs that
 * weren't started by a pull_request event (the factory starts CI with workflow_dispatch, because a
 * push with Actions' token starts nothing), so the commit's check runs and statuses are merged in.
 * For a name seen more than once, the newest check run wins.
 */
export function mergeChecks(
  rollup: { name: string; conclusion: string }[],
  checkRuns: CommitCheckRun[],
  statuses: CommitStatus[],
): { name: string; conclusion: string }[] {
  const byName = new Map<string, string>();
  for (const c of rollup) byName.set(c.name, c.conclusion);
  for (const r of [...checkRuns].sort((a, b) => a.id - b.id)) {
    byName.set(r.name, r.status === "completed" ? (r.conclusion ?? "").toUpperCase() : "PENDING");
  }
  for (const s of statuses) byName.set(s.context, s.state.toUpperCase());
  return [...byName].map(([name, conclusion]) => ({ name, conclusion }));
}

/**
 * What to do with a CI run GitHub started for the Actions bot's pull_request event, so a merge
 * doesn't leave it behind as a red X. A run waiting for "Approve and run workflows" can show as
 * completed with conclusion action_required, and GitHub won't cancel a completed run: delete it.
 * A run still queued or waiting is cancelled. Anything else already ran or ended: leave it.
 */
/**
 * The people a PR waits on: its assignees (the factory assigns the person who approved the issue),
 * without bots, who can't review.
 */
export function prOwners(assignees: { login: string }[]): string[] {
  return [...new Set(assignees.map((a) => a.login))].filter(
    (login) => !login.endsWith("[bot]") && login !== "github-actions" && login !== "Copilot",
  );
}

export function botRunAction(
  status: string,
  conclusion: string | null,
): "cancel" | "delete" | "leave" {
  if (status !== "completed") return "cancel";
  return conclusion === "action_required" ? "delete" : "leave";
}
