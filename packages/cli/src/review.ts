// The reviewer: an independent, read-only Claude session reviews a PR and the script posts the result.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { previewPages } from "./config.ts";
import { parseReview, reviewComment, verdict } from "./review-format.ts";
import { claudeEnv, readFactory } from "./shared.ts";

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
    const preview = capturePreview(repo, pr.number, pr.headRefOid, worktree, runDir, cwd);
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
      preview,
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
      env: { ...process.env, ...claudeEnv() },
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

/**
 * Waits for the PR's deploy preview of this exact commit, then takes phone-width screenshots of
 * the pages it touches. Returns the prompt section for the reviewer (or why there's no preview).
 */
function capturePreview(
  repo: string,
  pr: number,
  sha: string,
  worktree: string,
  runDir: string,
  cwd: string,
): string {
  const config = readFactory(cwd).preview;
  if (!config)
    return "There is no deploy preview for this repo, so the rendered page can't be checked.";
  const deadline = Date.now() + 8 * 60 * 1000;
  let state = "pending";
  while (Date.now() < deadline) {
    const statuses = JSON.parse(
      run(
        "gh",
        ["api", `repos/${repo}/commits/${sha}/status`, "--jq", "[.statuses[] | {context, state}]"],
        cwd,
      ),
    ) as { context: string; state: string }[];
    state = statuses.find((s) => /deploy-preview/.test(s.context))?.state ?? "pending";
    if (state !== "pending") break;
    run("sleep", ["15"], cwd);
  }
  if (state !== "success")
    return `The deploy preview for this commit is ${state}, so the rendered page wasn't checked. Say so in your summary.`;

  const base = config.url.replace("{pr}", String(pr));
  const changed = run("gh", ["pr", "diff", String(pr), "--name-only"], cwd)
    .split("\n")
    .filter(Boolean);
  const pages = previewPages(changed, config.pages, config.pageFrom);
  const dir = join(worktree, ".lightsout", "preview");
  mkdirSync(dir, { recursive: true });
  const lines = [
    `The deploy preview of this commit is live at ${base}. Phone-width screenshots, taken by the runner:`,
  ];
  for (const page of pages) {
    const name = page === "/" ? "home" : page.replace(/^\//, "").replaceAll("/", "-");
    const png = join(dir, `${name}.png`);
    try {
      const text = screenshot(base + page, png, cwd);
      copyFileSync(png, join(runDir, `${name}.png`));
      lines.push(
        `- \`${page}\`: read the image .lightsout/preview/${name}.png. Page text: ${text}`,
      );
    } catch (error) {
      lines.push(
        `- \`${page}\`: couldn't capture (${error instanceof Error ? error.message.split("\n")[0] : String(error)}).`,
      );
    }
  }
  try {
    run("agent-browser", ["close"], cwd);
  } catch {
    // Not installed, or already closed.
  }
  lines.push(
    "Look at every screenshot. A page that doesn't render, shows wrong numbers, overflows on a phone or breaks docs/DESIGN.md is a finding; cite the page instead of a file line when that's where you saw it.",
  );
  return lines.join("\n");
}

/** Phone-width screenshot of a page. agent-browser when it's installed, else Playwright's CLI. */
function screenshot(url: string, png: string, cwd: string): string {
  try {
    run("agent-browser", ["open", url], cwd);
    run("agent-browser", ["set", "viewport", "420", "1400"], cwd);
    run("agent-browser", ["screenshot", png], cwd);
    return run("agent-browser", ["eval", "document.body.innerText.slice(0, 2500)"], cwd);
  } catch (error) {
    if (!(error instanceof Error && /ENOENT/.test(error.message))) throw error;
  }
  // Playwright's CLI, installed globally by the workflow: not npx inside the project, whose devEngines
  // may refuse npm.
  run(
    "playwright",
    ["screenshot", "--viewport-size=420,1400", "--wait-for-timeout=1500", url, png],
    tmpdir(),
  );
  return "(page text not captured; read the screenshot)";
}
