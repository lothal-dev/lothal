// The reviewer: an independent, read-only Claude session reviews a PR and the script posts the result.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { modelFor, previewPages, previewState, type DeployCheck } from "./config.ts";
import { runCopilotReview } from "./builder.ts";
import type { PreviewLink } from "./review-format.ts";
import { linkedIssue, parseDoneWhen, specText } from "./issue.ts";
import {
  coverDoneWhen,
  flagCounts,
  parseReview,
  reviewComment,
  unreadableReview,
  verdict,
  type Review,
} from "./review-format.ts";
import {
  detachedWorktree,
  errorText,
  fetchPrHead,
  log,
  newRunDir,
  readFactory,
  record,
  removeWorktree,
  repoName,
  repoRunsDir,
  run,
  runClaude,
  worktreePath,
} from "./shared.ts";

export interface ReviewOptions {
  repoDir: string;
  pr: number;
  post: boolean;
  maxBudgetUsd: number;
  model?: string;
  /** Off when scoring: old PRs' previews are gone, and screenshots would change the prompt. */
  preview?: boolean;
  /** A scoring run: recorded apart, so the gate and --if-unreviewed never take it as the PR's review. */
  scoring?: boolean;
}

export interface ReviewResult {
  verdict: "clean" | "flag";
  findings: number;
  review: Review;
  /** False when the reply couldn't be read and the review is the stand-in that needs a person. */
  readable: boolean;
  costUsd?: number;
}

const SKILL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills/review-diff/SKILL.md",
);

/** The issue text saved when the label was added, if this machine ran the build; else the current text. */
function issueText(repo: string, issue: number, cwd: string): { text: string; snapshot: boolean } {
  const dir = repoRunsDir(repo);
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

export function reviewPr(opts: ReviewOptions): ReviewResult {
  const cwd = resolve(opts.repoDir);
  const repo = repoName(cwd);
  const pr = JSON.parse(
    run("gh", ["pr", "view", String(opts.pr), "--json", "number,title,body,headRefOid"], cwd),
  ) as {
    number: number;
    title: string;
    body: string;
    headRefOid: string;
  };
  const issue = linkedIssue(pr.body);
  const spec = issue ? issueText(repo, issue, cwd) : { text: "(no linked issue)", snapshot: false };
  const diff = run("gh", ["pr", "diff", String(opts.pr)], cwd);

  const runDir = newRunDir(repo, `review-${opts.pr}`);
  writeFileSync(join(runDir, "diff.patch"), diff);

  // Check out the PR head so the reviewer can read whole files, not just the diff. The checkout
  // is exactly the commit the verdict is recorded against.
  const worktree = worktreePath(cwd, repo, `review-${opts.pr}`);
  fetchPrHead(cwd, pr.number, pr.headRefOid);
  detachedWorktree(cwd, worktree, pr.headRefOid);

  try {
    // The checkout is code nobody has reviewed. Claude Code would load its settings, and run any
    // hooks in them, without asking: take them out of this throwaway copy before the session starts.
    for (const name of ["settings.json", "settings.local.json"])
      rmSync(join(worktree, ".claude", name), { force: true });
    const { text: preview, links: previewLinks } =
      opts.preview === false
        ? {
            text: "There is no deploy preview for this review, so the rendered page can't be checked.",
            links: [],
          }
        : capturePreview(repo, pr.number, pr.headRefOid, worktree, runDir, cwd);
    const skill = readFileSync(SKILL, "utf8").replace(/^---[\s\S]*?---\n/, "");
    const prompt = [
      skill,
      "## This review",
      `PR #${pr.number}: ${pr.title}. The working directory is the PR's code; read any file you need.`,
      spec.snapshot
        ? "The issue text below was saved when the label was added."
        : "The issue text below is its current text.",
      "<issue>",
      specText(spec.text),
      "</issue>",
      "<diff>",
      diff,
      "</diff>",
      preview,
      "CI runs the ready check and the tests on this PR, so you don't need to.",
      'Report on every "Done when" line of the issue, each copied word for word. Reply with the JSON object only.',
    ].join("\n\n");
    const args = [
      "--disallowedTools",
      "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
      "--max-budget-usd",
      String(opts.maxBudgetUsd),
      // No CLAUDE.md, skills, hooks or agents from the PR's checkout.
      "--safe-mode",
    ];
    if (opts.model) args.push("--model", opts.model);
    const agent = readFactory(cwd).reviewAgent;
    const model = modelFor(agent, opts.model);
    log(`reviewing PR #${pr.number}${agent === "copilot" ? " with GitHub Copilot CLI" : ""}`);
    const reply =
      agent === "copilot"
        ? runCopilotReview(prompt, worktree, runDir, model)
        : runClaude({
            prompt,
            args,
            cwd: worktree,
            minutes: 20,
            saveTo: join(runDir, "agent.json"),
          });
    // A reply that can't be read is still a review: one that sends the PR to a person.
    let review: Review;
    let readable = true;
    try {
      if (reply.isError)
        throw new Error(`the session ended with an error: ${reply.result.slice(0, 300)}`);
      review = coverDoneWhen(parseReview(reply.result), issue ? parseDoneWhen(spec.text) : []);
    } catch (error) {
      log(`PR #${pr.number}: ${errorText(error)}`);
      writeFileSync(join(runDir, "reply.txt"), reply.result);
      review = unreadableReview(errorText(error));
      readable = false;
    }
    writeFileSync(join(runDir, "review.json"), JSON.stringify(review, null, 2));
    const body = reviewComment(
      review,
      pr.headRefOid,
      previewLinks,
      agent === "copilot" ? "GitHub Copilot" : "Claude",
    );
    writeFileSync(join(runDir, "comment.md"), body);
    const v = verdict(review);
    if (opts.post)
      run("gh", ["pr", "comment", String(opts.pr), "--body-file", join(runDir, "comment.md")], cwd);
    record({
      type: opts.scoring ? "review-score-run" : "review",
      model: model ?? null,
      agent,
      repo,
      pr: opts.pr,
      issue,
      verdict: v,
      findings: review.findings.length,
      ...flagCounts(review),
      headSha: pr.headRefOid,
      costUsd: reply.costUsd,
      posted: opts.post,
      runDir,
    });
    log(
      `PR #${pr.number}: ${v}, ${review.findings.length} finding(s)${opts.post ? ", posted" : `. Comment saved: ${join(runDir, "comment.md")}`}`,
    );
    return {
      verdict: v,
      findings: review.findings.length,
      review,
      readable,
      costUsd: reply.costUsd,
    };
  } finally {
    removeWorktree(cwd, worktree);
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
): { text: string; links: PreviewLink[] } {
  const config = readFactory(cwd).preview;
  if (!config)
    return {
      text: "There is no deploy preview for this repo, so the rendered page can't be checked.",
      links: [],
    };
  const deadline = Date.now() + 8 * 60 * 1000;
  let state: ReturnType<typeof previewState> = "pending";
  while (Date.now() < deadline) {
    const statuses = JSON.parse(
      run(
        "gh",
        ["api", `repos/${repo}/commits/${sha}/status`, "--jq", "[.statuses[] | {context, state}]"],
        cwd,
      ),
    ) as { context: string; state: string }[];
    const checks = JSON.parse(
      run(
        "gh",
        [
          "api",
          `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
          "--jq",
          '[.check_runs[] | {name, app: (.app.slug // ""), status, conclusion, title: .output.title}]',
        ],
        cwd,
      ),
    ) as DeployCheck[];
    state = previewState(statuses, checks, config.statusContext);
    if (state !== "pending") break;
    run("sleep", ["15"], cwd);
  }
  if (state === "skipped")
    return {
      text: "The deploy service didn't build a preview of this commit (its build was canceled, which Netlify does when nothing it builds changed), so there is no rendered page to look at.",
      links: [],
    };
  if (state !== "success")
    return {
      text: `The deploy preview for this commit is ${state === "pending" ? "still not ready after 8 minutes" : "failing"}, so the rendered page wasn't checked. Say so in your summary.`,
      links: [],
    };

  const base = config.url.replace("{pr}", String(pr));
  const changed = run("gh", ["pr", "diff", String(pr), "--name-only"], cwd)
    .split("\n")
    .filter(Boolean);
  const pages = previewPages(changed, config.pages, config.pageFrom);
  const links: PreviewLink[] = [];
  const dir = join(worktree, ".lothal", "preview");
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
      links.push({ page, url: base + page });
      lines.push(`- \`${page}\`: read the image .lothal/preview/${name}.png. Page text: ${text}`);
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
  return { text: lines.join("\n"), links };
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
