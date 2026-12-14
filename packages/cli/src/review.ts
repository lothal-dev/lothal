// The reviewer: an independent, read-only Claude session reviews a PR and the script posts the result.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReview, reviewComment, verdict } from "./review-format.ts";

export interface ReviewOptions {
  repoDir: string;
  pr: number;
  post: boolean;
  maxBudgetUsd: number;
  model?: string;
}

const SKILL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills/review-diff/SKILL.md",
);
const HOME = join(homedir(), ".lightsout");

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
  }).trim();
}

function log(message: string): void {
  process.stdout.write(`lightsout: ${message}\n`);
}

/** The issue text saved when the label was added, if this machine ran the build; else the current text. */
function issueText(repo: string, issue: number, cwd: string): { text: string; snapshot: boolean } {
  const dir = join(HOME, "runs", repo.replace("/", "__"));
  const runs = existsSync(dir)
    ? readdirSync(dir)
        .filter((d) => d.startsWith(`${issue}-`))
        .sort()
    : [];
  const latest = runs.at(-1);
  if (latest && existsSync(join(dir, latest, "issue.md"))) {
    return { text: readFileSync(join(dir, latest, "issue.md"), "utf8"), snapshot: true };
  }
  const body = run(
    "gh",
    [
      "issue",
      "view",
      String(issue),
      "--json",
      "title,body",
      "--jq",
      '"# " + .title + "\n\n" + .body',
    ],
    cwd,
  );
  return { text: body, snapshot: false };
}

export function reviewPr(opts: ReviewOptions): { verdict: "clean" | "flag"; findings: number } {
  const cwd = resolve(opts.repoDir);
  const repo = run(
    "gh",
    ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    cwd,
  );
  const pr = JSON.parse(
    run(
      "gh",
      ["pr", "view", String(opts.pr), "--json", "number,title,body,headRefName,headRefOid"],
      cwd,
    ),
  ) as {
    number: number;
    title: string;
    body: string;
    headRefName: string;
    headRefOid: string;
  };
  const issue = Number(/(?:fixes|closes|resolves) #(\d+)/i.exec(pr.body)?.[1]);
  const spec = issue ? issueText(repo, issue, cwd) : { text: "(no linked issue)", snapshot: false };
  const diff = run("gh", ["pr", "diff", String(opts.pr)], cwd);

  const runDir = join(
    HOME,
    "runs",
    repo.replace("/", "__"),
    `review-${opts.pr}-${new Date().toISOString().replaceAll(":", "-")}`,
  );
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "diff.patch"), diff);

  // Check out the PR head so the reviewer can read whole files, not just the diff.
  const worktree = join(
    dirname(cwd),
    ".lightsout-worktrees",
    `${repo.split("/")[1]}-review-${opts.pr}`,
  );
  run("git", ["fetch", "origin", pr.headRefName], cwd);
  run("git", ["worktree", "add", "--detach", worktree, "FETCH_HEAD"], cwd);

  try {
    const skill = readFileSync(SKILL, "utf8").replace(/^---[\s\S]*?---\n/, "");
    const prompt = [
      skill,
      "## This review",
      `PR #${pr.number}: ${pr.title}. The working directory is the PR's code; read any file you need.`,
      spec.snapshot
        ? "The issue text below was saved when the label was added."
        : "The issue text below is its current text.",
      "<issue>",
      spec.text,
      "</issue>",
      "<diff>",
      diff,
      "</diff>",
      "CI runs the ready check and the tests on this PR, so you don't need to.",
      "Reply with the JSON object only.",
    ].join("\n\n");
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--disallowedTools",
      "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
      "--max-budget-usd",
      String(opts.maxBudgetUsd),
      "--no-session-persistence",
      "--strict-mcp-config",
    ];
    if (opts.model) args.push("--model", opts.model);
    log(`reviewing PR #${pr.number}`);
    const agent = spawnSync("claude", args, {
      cwd: worktree,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
      timeout: 20 * 60 * 1000,
    });
    writeFileSync(join(runDir, "agent.json"), agent.stdout ?? "");
    const result = JSON.parse(agent.stdout || "{}") as { result?: string; total_cost_usd?: number };
    const review = parseReview(result.result ?? "");
    writeFileSync(join(runDir, "review.json"), JSON.stringify(review, null, 2));
    const body = reviewComment(review);
    writeFileSync(join(runDir, "comment.md"), body);
    const v = verdict(review);
    if (opts.post)
      run("gh", ["pr", "comment", String(opts.pr), "--body-file", join(runDir, "comment.md")], cwd);
    appendFileSync(
      join(HOME, "runs.jsonl"),
      JSON.stringify({
        at: new Date().toISOString(),
        type: "review",
        repo,
        pr: opts.pr,
        issue,
        verdict: v,
        findings: review.findings.length,
        headSha: pr.headRefOid,
        costUsd: result.total_cost_usd,
        posted: opts.post,
        runDir,
      }) + "\n",
    );
    log(
      `PR #${pr.number}: ${v}, ${review.findings.length} finding(s)${opts.post ? ", posted" : `. Comment saved: ${join(runDir, "comment.md")}`}`,
    );
    return { verdict: v, findings: review.findings.length };
  } finally {
    run("git", ["worktree", "remove", "--force", worktree], cwd);
  }
}
