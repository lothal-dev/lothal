// lightsout audit: audit merged PRs with the gate's verdict hidden until your call is recorded.
import { createInterface } from "node:readline/promises";
import {
  auditComment,
  kindsOf,
  parseAuditMarker,
  summarize,
  type AuditEntry,
} from "./audit-rules.ts";
import { linkedIssue } from "./issue.ts";
import { comment, log, readFactory, repoName, run } from "./shared.ts";

export interface AuditOptions {
  repoDir: string;
  pr?: number;
  /** Record a miss found after the merge (revert, rollback, hotfix) against this PR. */
  miss?: number;
  reason?: string;
  summary?: boolean;
  /** Which merged PRs count as the factory's (default "factory/"). */
  branchPrefix?: string;
}

interface MergedPr {
  number: number;
  title: string;
  mergedAt: string;
  headRefName: string;
  files: Array<{ path: string }>;
}

const WRITERS = new Set(["admin", "maintain", "write"]);

export async function audit(opts: AuditOptions): Promise<boolean> {
  const cwd = opts.repoDir;
  const repo = repoName(cwd);
  const kinds = readKinds(cwd);
  if (opts.miss) return recordMiss(repo, opts.miss, opts.reason, kinds, cwd);
  if (opts.pr) return auditOne(repo, opts.pr, kinds, cwd);

  const merged = mergedPrs(cwd, opts.branchPrefix ?? "factory/");
  const entries = merged.flatMap((pr) => auditsOf(repo, pr.number, cwd));
  if (opts.summary) {
    const rows = summarize(entries);
    if (rows.length === 0) log("no audits recorded yet");
    for (const r of rows)
      process.stdout.write(
        `${r.kind.padEnd(16)} ${String(r.audits).padStart(4)} audits  ${String(r.misses).padStart(3)} misses  ${String(r.cleanInRow).padStart(4)} clean in a row\n`,
      );
    return true;
  }
  const audited = new Set(entries.filter((e) => e.call !== "miss").map((e) => e.pr));
  const due = merged.filter((pr) => !audited.has(pr.number));
  if (due.length === 0) log("every merged factory PR has an audit");
  const byKind = new Map<string, MergedPr[]>();
  for (const pr of due)
    for (const kind of kindsOf(
      pr.files.map((f) => f.path),
      kinds,
    ))
      byKind.set(kind, [...(byKind.get(kind) ?? []), pr]);
  for (const [kind, prs] of [...byKind].sort()) {
    process.stdout.write(`\n${kind}\n`);
    for (const pr of prs) process.stdout.write(`  #${pr.number} ${pr.title}\n`);
  }
  if (due.length) log(`audit one with: lightsout audit --pr <n>`);
  return true;
}

function readKinds(cwd: string): Record<string, string[]> {
  try {
    return readFactory(cwd).audit.kinds;
  } catch {
    // A repo without the factory (a read-only audit for a team): every PR is "other".
    return {};
  }
}

function mergedPrs(cwd: string, prefix: string): MergedPr[] {
  const all = JSON.parse(
    run(
      "gh",
      [
        "pr",
        "list",
        "--state",
        "merged",
        "--limit",
        "200",
        "--json",
        "number,title,mergedAt,headRefName,files",
      ],
      cwd,
    ),
  ) as MergedPr[];
  return all.filter((pr) => pr.headRefName.startsWith(prefix));
}

const permissions = new Map<string, boolean>();
/**
 * Audits are done by people. The Actions bot is never trusted here: it posts text agents wrote
 * (review summaries, failure output), which a PR could steer into a fake audit line.
 */
function canWrite(repo: string, login: string, cwd: string): boolean {
  if (login.endsWith("[bot]")) return false;
  if (!permissions.has(login)) {
    let level = "none";
    try {
      level = run(
        "gh",
        ["api", `repos/${repo}/collaborators/${login}/permission`, "-q", ".permission"],
        cwd,
      );
    } catch {
      // Not a collaborator.
    }
    permissions.set(login, WRITERS.has(level));
  }
  return permissions.get(login)!;
}

/** Audits recorded on a PR by people who can push. Anyone can comment on a public repo. */
function auditsOf(repo: string, pr: number, cwd: string): AuditEntry[] {
  const lines = run(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repo}/issues/${pr}/comments?per_page=100`,
      "--jq",
      ".[] | {author: .user.login, body} | @json",
    ],
    cwd,
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { author: string; body: string });
  return lines
    .filter((c) => c.body.includes("lightsout-audit:") && canWrite(repo, c.author, cwd))
    .map((c) => parseAuditMarker(c.body))
    .filter((e): e is AuditEntry => e !== undefined && e.pr === pr);
}

function prInfo(pr: number, cwd: string) {
  return JSON.parse(
    run("gh", ["pr", "view", String(pr), "--json", "title,body,mergedAt,files,labels"], cwd),
  ) as {
    title: string;
    body: string;
    mergedAt: string | null;
    files: Array<{ path: string }>;
    labels: Array<{ name: string }>;
  };
}

function me(cwd: string): string {
  return run("gh", ["api", "user", "--jq", ".login"], cwd);
}

async function auditOne(
  repo: string,
  pr: number,
  kinds: Record<string, string[]>,
  cwd: string,
): Promise<boolean> {
  const info = prInfo(pr, cwd);
  if (!info.mergedAt) {
    log(`#${pr} isn't merged: audits are of what merged`);
    return false;
  }
  const issue = linkedIssue(info.body);
  const out = process.stdout;
  out.write(`\n# PR #${pr}: ${info.title}\n`);
  if (issue) {
    const text = run(
      "gh",
      [
        "issue",
        "view",
        String(issue),
        "--json",
        "title,body",
        "--jq",
        '"# " + .title + "\\n\\n" + .body',
      ],
      cwd,
    );
    out.write(`\n## The issue (#${issue})\n\n${text}\n`);
  }
  // The diff and the issue only: the gate's verdict and the review stay hidden until the call is in.
  out.write(`\n## The diff\n\n${run("gh", ["pr", "diff", String(pr)], cwd)}\n`);

  const ask = createInterface({ input: process.stdin, output: process.stdout });
  let call: AuditEntry["call"] | undefined;
  while (!call) {
    const answer = (await ask.question("\nWould a careful reviewer have blocked this? (y/n) "))
      .trim()
      .toLowerCase();
    if (answer === "y") call = "defect";
    else if (answer === "n") call = "clean";
  }
  let reason = "";
  while (!reason) reason = (await ask.question("Why, in one line: ")).trim();
  ask.close();

  const entry: AuditEntry = {
    pr,
    kinds: kindsOf(
      info.files.map((f) => f.path),
      kinds,
    ),
    call,
    reason,
    auditor: me(cwd),
    at: new Date().toISOString(),
    mergedAt: info.mergedAt,
  };
  comment("pr", pr, auditComment(entry), cwd);
  log(`recorded on #${pr}: ${call}`);

  // Now the verdict can be shown next to the call.
  const labels = info.labels.map((l) => l.name);
  const gate = labels.includes("needs-person")
    ? "needs a person (a person merged it)"
    : labels.includes("would-merge")
      ? "would merge (observe mode)"
      : "merged by the gate, or merged by hand";
  out.write(`\nThe gate said: ${gate}\n`);
  const review = run(
    "gh",
    [
      "api",
      `repos/${repo}/issues/${pr}/comments?per_page=100`,
      "--jq",
      '[.[] | select(.body | startswith("## lightsout review"))] | last | .body // ""',
    ],
    cwd,
  );
  if (review) out.write(`\nThe review:\n\n${review}\n`);
  return true;
}

function recordMiss(
  repo: string,
  pr: number,
  reason: string | undefined,
  kinds: Record<string, string[]>,
  cwd: string,
): boolean {
  if (!reason) {
    log('say what was found: --reason "reverted in #12: broke sign-in"');
    return false;
  }
  const info = prInfo(pr, cwd);
  const entry: AuditEntry = {
    pr,
    kinds: kindsOf(
      info.files.map((f) => f.path),
      kinds,
    ),
    call: "miss",
    reason,
    auditor: me(cwd),
    at: new Date().toISOString(),
    mergedAt: info.mergedAt ?? undefined,
  };
  comment("pr", pr, auditComment(entry), cwd);
  log(`recorded a miss on #${pr} (${repo})`);
  return true;
}
