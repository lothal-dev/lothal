// The gate: decides whether a factory PR merges by itself or waits for a person.
import { resolve } from "node:path";
import { isTestFile } from "./config.ts";
import {
  botRunAction,
  gateDecision,
  isCheck,
  mergeChecks,
  type CommitCheckRun,
  type CommitStatus,
} from "./gate-rules.ts";
import { parseReviewMarker } from "./review-format.ts";
import { parseSplitMarker } from "./split-rules.ts";
import { approvalsAt, peopleWaiting } from "./respond-rules.ts";
import { prConversation } from "./respond.ts";
import { linkedIssue } from "./issue.ts";
import {
  comment,
  dispatchWorkflow,
  ensureLabel,
  errorText,
  log,
  readFactory,
  record,
  records,
  repoName,
  run,
  trustedComments,
} from "./shared.ts";

export interface GateOptions {
  repoDir: string;
  pr: number;
  /** Seconds to wait for CI to finish (default 600). */
  waitSeconds?: number;
}

interface PrState {
  number: number;
  state: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  body: string;
  changedFiles: number;
  /** Filled in from the commit API: checks the PR rollup misses. */
  commitCheckRuns?: CommitCheckRun[];
  commitStatuses?: CommitStatus[];
  statusCheckRollup: {
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }[];
}

interface PrFile {
  path: string;
  /** The old path, when the file was renamed. */
  previous: string | null;
  additions: number;
  deletions: number;
}

function prState(pr: number, cwd: string): PrState {
  const state = prRollup(pr, cwd);
  const repo = repoName(cwd);
  state.commitCheckRuns = JSON.parse(
    run(
      "gh",
      [
        "api",
        `repos/${repo}/commits/${state.headRefOid}/check-runs?per_page=100`,
        "--jq",
        "[.check_runs[] | {id, name, status, conclusion}]",
      ],
      cwd,
    ) || "[]",
  ) as CommitCheckRun[];
  state.commitStatuses = JSON.parse(
    run(
      "gh",
      [
        "api",
        `repos/${repo}/commits/${state.headRefOid}/status`,
        "--jq",
        "[.statuses[] | {context, state}]",
      ],
      cwd,
    ) || "[]",
  ) as CommitStatus[];
  return state;
}

function prRollup(pr: number, cwd: string): PrState {
  return JSON.parse(
    run(
      "gh",
      [
        "pr",
        "view",
        String(pr),
        "--json",
        "number,state,isDraft,headRefOid,baseRefName,body,changedFiles,statusCheckRollup",
      ],
      cwd,
    ),
  ) as PrState;
}

/** Every changed file. `gh pr view --json files` stops at 100, so this pages through the API. */
function prFiles(repo: string, pr: number, cwd: string): PrFile[] {
  return run(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repo}/pulls/${pr}/files?per_page=100`,
      "--jq",
      ".[] | {path: .filename, previous: (.previous_filename // null), additions, deletions} | tojson",
    ],
    cwd,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PrFile);
}

function checksOf(state: PrState): { name: string; conclusion: string }[] {
  const rollup = state.statusCheckRollup.map((c) => ({
    name: c.name ?? c.context ?? "check",
    conclusion: (c.conclusion || c.state || "").toUpperCase(),
  }));
  return mergeChecks(rollup, state.commitCheckRuns ?? [], state.commitStatuses ?? []);
}

/** True while a required check hasn't appeared yet or any check is still running. */
function stillWaiting(state: PrState, requiredChecks: string[]): boolean {
  const checks = checksOf(state);
  return (
    requiredChecks.some((wanted) => !checks.some((c) => isCheck(c.name, wanted))) ||
    checks.some((c) => ["", "PENDING", "EXPECTED"].includes(c.conclusion))
  );
}

export function gatePr(opts: GateOptions): { pass: boolean; merged: boolean } {
  const repoDir = resolve(opts.repoDir);
  const repo = repoName(repoDir);
  const config = readFactory(repoDir);

  // Wait for CI so the gate decides on finished checks. With no required check named, the gate
  // can't pass anyway, so there is nothing to wait for.
  let state = prState(opts.pr, repoDir);
  if (state.state !== "OPEN") {
    log(`PR #${opts.pr}: ${state.state.toLowerCase()}, nothing to gate`);
    return { pass: false, merged: false };
  }
  const deadline = Date.now() + (opts.waitSeconds ?? 600) * 1000;
  while (
    config.requiredChecks.length > 0 &&
    stillWaiting(state, config.requiredChecks) &&
    Date.now() < deadline
  ) {
    run("sleep", ["15"], repoDir);
    state = prState(opts.pr, repoDir);
  }

  const files = prFiles(repo, opts.pr, repoDir);
  const localReview = records()
    .filter(
      (r) =>
        r.type === "review" &&
        r.repo === repo &&
        r.pr === opts.pr &&
        r.headSha === state.headRefOid,
    )
    .at(-1) as { verdict: "clean" | "flag"; findings: number } | undefined;
  const review = localReview ?? reviewFromComments(repo, opts.pr, state.headRefOid, repoDir);
  const talk = prConversation(repo, opts.pr, repoDir);
  const decision = gateDecision({
    isDraft: state.isDraft,
    checks: checksOf(state),
    requiredChecks: config.requiredChecks,
    review,
    requireReviews: config.requireReviews,
    files: files.flatMap((f) => (f.previous ? [f.path, f.previous] : [f.path])),
    filesComplete: files.length === state.changedFiles,
    changedLines: files
      .filter((f) => !isTestFile(f.path))
      .reduce((sum, f) => sum + f.additions + f.deletions, 0),
    maxChangedLines: config.maxChangedLines,
    neverAuto: config.neverAuto,
    peopleWaiting: peopleWaiting(talk.comments, talk.reviews, talk.reviewComments),
    approvedBy: approvalsAt(talk.reviews, state.headRefOid),
  });

  ensureLabel("needs-person", "d93f0b", "The factory gate wants a person to look", repoDir);
  ensureLabel("would-merge", "0e8a16", "The gate would merge this (observe mode)", repoDir);
  const issue = linkedIssue(state.body);
  const passed =
    "the required checks passed, the review is clean, no protected files, within the size limit";
  let merged = false;
  if (decision.pass && config.gateMode === "auto") {
    cancelBotPrRuns(repo, state.headRefOid, repoDir);
    // Merge exactly the commit that was checked: a push that lands in between makes this fail.
    run(
      "gh",
      [
        "pr",
        "merge",
        String(opts.pr),
        "--squash",
        "--delete-branch",
        "--match-head-commit",
        state.headRefOid,
      ],
      repoDir,
    );
    merged = true;
    // A merged PR shouldn't keep an earlier "needs a person" from a run before the fix.
    run(
      "gh",
      [
        "pr",
        "edit",
        String(opts.pr),
        "--remove-label",
        "needs-person",
        "--remove-label",
        "would-merge",
      ],
      repoDir,
    );
    // GitHub doesn't run "Fixes #N" for merges made with the Actions token, so close it here.
    if (issue) {
      try {
        run("gh", ["issue", "close", String(issue), "--reason", "completed"], repoDir);
      } catch {
        // Already closed, or the token can't: the merge itself stands.
      }
      closeSplitParent(repo, issue, repoDir);
    }
    const notes = startAfterMerge(config.afterMerge, state.baseRefName, repoDir);
    comment(
      "pr",
      opts.pr,
      [
        `## lightsout gate\n\n**Merged by the gate:** ${passed}. It goes into the audit sample.`,
        ...notes,
      ].join("\n\n"),
      repoDir,
    );
  } else if (decision.pass) {
    run(
      "gh",
      [
        "pr",
        "edit",
        String(opts.pr),
        "--add-label",
        "would-merge",
        "--remove-label",
        "needs-person",
      ],
      repoDir,
    );
    comment(
      "pr",
      opts.pr,
      `## lightsout gate (observe mode)\n\n**Would merge:** ${passed}. A person merges while the gate is in observe mode.`,
      repoDir,
    );
  } else {
    run(
      "gh",
      [
        "pr",
        "edit",
        String(opts.pr),
        "--add-label",
        "needs-person",
        "--remove-label",
        "would-merge",
      ],
      repoDir,
    );
    comment(
      "pr",
      opts.pr,
      [
        "## lightsout gate",
        "",
        "**Needs a person:**",
        "",
        ...decision.reasons.map((r) => `- ${r}`),
      ].join("\n"),
      repoDir,
    );
  }
  if (issue) {
    comment(
      "issue",
      issue,
      merged
        ? `Done: PR #${opts.pr} was merged by the gate.`
        : decision.pass
          ? `PR #${opts.pr} is ready: the gate would merge it. Waiting for a person to merge (observe mode).`
          : `PR #${opts.pr} needs a person: ${decision.reasons.join(" ")}`,
      repoDir,
    );
  }
  log(
    `PR #${opts.pr}: ${merged ? "merged" : decision.pass ? "would merge (observe mode)" : `needs a person (${decision.reasons.length} reason(s))`}`,
  );
  record({
    type: "gate",
    repo,
    pr: opts.pr,
    issue,
    mode: config.gateMode,
    pass: decision.pass,
    merged,
    reasons: decision.reasons,
    headSha: state.headRefOid,
  });
  return { pass: decision.pass, merged };
}

/**
 * A merge made with GitHub Actions' own token doesn't start the project's push workflows, so the
 * deploy and CI on the default branch would silently not run. In Actions, start the workflows
 * factory.yaml lists under gate.after_merge. Returns a note for each one that couldn't start.
 */
function startAfterMerge(workflows: string[], base: string, cwd: string): string[] {
  if (process.env.GITHUB_ACTIONS !== "true") return [];
  const notes: string[] = [];
  for (const workflow of workflows) {
    try {
      dispatchWorkflow(workflow, base, cwd);
    } catch (error) {
      log(`couldn't start ${workflow} on ${base}: ${errorText(error)}`);
      notes.push(
        `**\`${workflow}\` didn't start on \`${base}\`** after the merge (${errorText(error).split("\n").at(-1)}). Start it by hand.`,
      );
    }
  }
  return notes;
}

/**
 * The lightsout review of this commit from the PR's comments, for a gate run on a fresh runner
 * that has no local record. Only comments by the factory's own identity count: anyone can comment
 * on a public repo.
 */
export function reviewFromComments(
  repo: string,
  pr: number,
  sha: string,
  cwd: string,
): { verdict: "clean" | "flag"; findings: number } | undefined {
  return trustedComments(repo, pr, cwd)
    .map((c) => parseReviewMarker(c.body, sha))
    .filter((r) => r !== undefined)
    .at(-1);
}

/**
 * CI runs GitHub starts for a pull_request event from the Actions bot wait for someone to press
 * "Approve and run workflows", and they never start on their own. The factory starts CI itself
 * (workflow_dispatch), and that run is what the gate checked. If a waiting run is left behind when
 * the gate merges and deletes the branch, GitHub ends it as a failure with no jobs, which puts a red
 * X on a PR that was checked. So remove those runs first (see botRunAction). Best effort: a run
 * that can't be removed doesn't stop the merge.
 */
/**
 * A part of a split closes its original once every part is closed. Only issues triage split carry
 * the hidden line naming their parent, so a person's own sub-issues are left alone.
 */
function closeSplitParent(repo: string, issue: number, cwd: string): void {
  try {
    const body = run("gh", ["api", `repos/${repo}/issues/${issue}`, "--jq", '.body // ""'], cwd);
    const parent = parseSplitMarker(body)?.parent;
    if (!parent) return;
    const left = run(
      "gh",
      [
        "api",
        `repos/${repo}/issues/${parent}/sub_issues`,
        "--paginate",
        "--jq",
        '.[] | select(.state == "open") | .number',
      ],
      cwd,
    );
    if (left.trim()) return;
    run(
      "gh",
      [
        "issue",
        "close",
        String(parent),
        "--reason",
        "completed",
        "--comment",
        "Every part of the split is done.",
      ],
      cwd,
    );
    log(`#${parent}: closed, every part of the split is done`);
  } catch (error) {
    log(`couldn't check the split this issue came from: ${errorText(error).split("\n")[0]}`);
  }
}

function cancelBotPrRuns(repo: string, sha: string, cwd: string): void {
  let runs: { id: string; status: string; conclusion: string | null }[] = [];
  try {
    runs = run(
      "gh",
      [
        "api",
        `repos/${repo}/actions/runs?head_sha=${sha}&event=pull_request&per_page=50`,
        "--jq",
        '.workflow_runs[] | select(.actor.login == "github-actions[bot]") | [.id, .status, .conclusion] | @tsv',
      ],
      cwd,
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id = "", status = "", conclusion = ""] = line.split("\t");
        return { id, status, conclusion: conclusion || null };
      });
  } catch (error) {
    log(`couldn't list waiting CI runs: ${errorText(error).split("\n")[0]}`);
    return;
  }
  if (runs.length === 0) log(`no CI runs from the bot's pull_request event on ${sha.slice(0, 7)}`);
  for (const r of runs) {
    const action = botRunAction(r.status, r.conclusion);
    const seen = `CI run ${r.id} (${r.status}${r.conclusion ? `/${r.conclusion}` : ""})`;
    if (action === "leave") continue;
    try {
      if (action === "cancel") {
        try {
          run("gh", ["api", "-X", "POST", `repos/${repo}/actions/runs/${r.id}/cancel`], cwd);
          log(`cancelled ${seen}: the dispatched run already checked this commit`);
          continue;
        } catch (error) {
          log(`couldn't cancel ${seen}: ${errorText(error).split("\n")[0]}; deleting it instead`);
        }
      }
      run("gh", ["api", "-X", "DELETE", `repos/${repo}/actions/runs/${r.id}`], cwd);
      log(
        `deleted ${seen}: it was waiting for approval, and the dispatched run already checked this commit`,
      );
    } catch (error) {
      log(`couldn't remove ${seen}: ${errorText(error).split("\n")[0]}`);
    }
  }
}
