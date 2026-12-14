// The gate: decides whether a factory PR merges by itself or waits for a person.
import { resolve } from "node:path";
import { isTestFile } from "./config.ts";
import { gateDecision } from "./gate-rules.ts";
import {
  comment,
  ensureLabel,
  log,
  readFactory,
  record,
  records,
  repoName,
  run,
} from "./shared.ts";

export interface GateOptions {
  repoDir: string;
  pr: number;
  /** Seconds to wait for CI to finish (default 600). */
  waitSeconds?: number;
}

interface PrState {
  number: number;
  isDraft: boolean;
  headRefOid: string;
  additions: number;
  deletions: number;
  body: string;
  files: { path: string; additions: number; deletions: number }[];
  statusCheckRollup: {
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string;
    state?: string;
  }[];
}

function prState(pr: number, cwd: string): PrState {
  return JSON.parse(
    run(
      "gh",
      [
        "pr",
        "view",
        String(pr),
        "--json",
        "number,isDraft,headRefOid,additions,deletions,body,files,statusCheckRollup",
      ],
      cwd,
    ),
  ) as PrState;
}

function checksOf(state: PrState): { name: string; conclusion: string }[] {
  return state.statusCheckRollup.map((c) => ({
    name: c.name ?? c.context ?? "check",
    conclusion: (c.conclusion || c.state || "").toUpperCase(),
  }));
}

export function gatePr(opts: GateOptions): { pass: boolean; merged: boolean } {
  const repoDir = resolve(opts.repoDir);
  const repo = repoName(repoDir);
  const config = readFactory(repoDir);

  // Wait for CI so the gate decides on finished checks.
  let state = prState(opts.pr, repoDir);
  const deadline = Date.now() + (opts.waitSeconds ?? 600) * 1000;
  while (
    (checksOf(state).length === 0 ||
      checksOf(state).some((c) => c.conclusion === "" || c.conclusion === "PENDING")) &&
    Date.now() < deadline
  ) {
    run("sleep", ["15"], repoDir);
    state = prState(opts.pr, repoDir);
  }

  const review = records()
    .filter(
      (r) =>
        r.type === "review" &&
        r.repo === repo &&
        r.pr === opts.pr &&
        r.headSha === state.headRefOid,
    )
    .at(-1) as { verdict: "clean" | "flag"; findings: number } | undefined;
  const decision = gateDecision({
    isDraft: state.isDraft,
    checks: checksOf(state),
    review,
    files: state.files.map((f) => f.path),
    changedLines: state.files
      .filter((f) => !isTestFile(f.path))
      .reduce((sum, f) => sum + f.additions + f.deletions, 0),
    maxChangedLines: config.maxChangedLines,
    neverAuto: config.neverAuto,
  });

  ensureLabel("needs-person", "d93f0b", "The factory gate wants a person to look", repoDir);
  ensureLabel("would-merge", "0e8a16", "The gate would merge this (observe mode)", repoDir);
  const issue = Number(/(?:fixes|closes|resolves) #(\d+)/i.exec(state.body)?.[1]);
  let merged = false;
  if (decision.pass && config.gateMode === "auto") {
    run("gh", ["pr", "merge", String(opts.pr), "--squash", "--delete-branch"], repoDir);
    merged = true;
    comment(
      "pr",
      opts.pr,
      "## lightsout gate\n\n**Merged by the gate:** CI passed, the review is clean, no protected files, within the size limit. It goes into the audit sample.",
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
      "## lightsout gate (observe mode)\n\n**Would merge:** CI passed, the review is clean, no protected files, within the size limit. A person merges while the gate is in observe mode.",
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
