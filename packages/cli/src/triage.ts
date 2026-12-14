// Triage: checks a new issue before a maintainer approves it for the factory.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import { formCheck, TRIAGE_MARKER, triageComment, type Triage } from "./triage-rules.ts";
import {
  claudeEnv,
  ensureLabel,
  log,
  newRunDir,
  record,
  repoName,
  run,
  setLabel,
} from "./shared.ts";

const SKILL = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills/triage-issue/SKILL.md",
);

export interface TriageOptions {
  repoDir: string;
  issue: number;
  maxBudgetUsd: number;
  model?: string;
  /** Only the free form check, no model (for example when no Claude token is set). */
  formOnly?: boolean;
}

/** Pulls a JSON object out of the model's reply. */
function parseJson<T>(text: string): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  return JSON.parse(fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as T;
}

/** Posts the triage comment, or updates the earlier one so the issue doesn't fill with comments. */
function upsertComment(repo: string, issue: number, body: string, cwd: string): void {
  const existing = run(
    "gh",
    [
      "api",
      `repos/${repo}/issues/${issue}/comments`,
      "--paginate",
      "--jq",
      `.[] | select(.body | contains("${TRIAGE_MARKER}")) | .id`,
    ],
    cwd,
  )
    .split("\n")
    .filter(Boolean)
    .at(-1);
  if (existing)
    run(
      "gh",
      ["api", "-X", "PATCH", `repos/${repo}/issues/comments/${existing}`, "-f", `body=${body}`],
      cwd,
    );
  else run("gh", ["issue", "comment", String(issue), "--body", body], cwd);
}

export function triageIssue(opts: TriageOptions): { ready: boolean } {
  const cwd = resolve(opts.repoDir);
  const repo = repoName(cwd);
  const issue = JSON.parse(
    run("gh", ["issue", "view", String(opts.issue), "--json", "number,title,body,state"], cwd),
  ) as {
    number: number;
    title: string;
    body: string;
    state: string;
  };
  if (issue.state !== "OPEN") {
    log(`#${issue.number}: closed, not triaged`);
    return { ready: false };
  }
  ensureLabel(
    "needs-info",
    "fbca04",
    "The issue needs more detail before the factory can build it",
    cwd,
  );
  ensureLabel(
    "triaged",
    "0e8a16",
    "Triage found it ready; a maintainer can add the factory label",
    cwd,
  );

  const form = formCheck(issue.title, issue.body ?? "");
  let triage: Triage | undefined;
  let costUsd: number | undefined;
  if (form.ok && !opts.formOnly) {
    const others = run(
      "gh",
      [
        "issue",
        "list",
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,title",
        "--jq",
        '.[] | "#\\(.number) \\(.title)"',
      ],
      cwd,
    )
      .split("\n")
      .filter((line) => line && !line.startsWith(`#${issue.number} `));
    const skill = readFileSync(SKILL, "utf8").replace(/^---[\s\S]*?---\n/, "");
    const prompt = [
      skill,
      "## This issue",
      "<issue>",
      `# ${issue.title}`,
      "",
      issue.body,
      "</issue>",
      "Other open issues:",
      others.join("\n") || "(none)",
      "Reply with the JSON object only.",
    ].join("\n\n");
    const runDir = newRunDir(repo, `triage-${issue.number}`);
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
    const agent = spawnSync("claude", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
      env: { ...process.env, ...claudeEnv() },
    });
    writeFileSync(join(runDir, "agent.json"), agent.stdout ?? "");
    const result = JSON.parse(agent.stdout || "{}") as { result?: string; total_cost_usd?: number };
    costUsd = result.total_cost_usd;
    triage = parseJson<Triage>(result.result ?? "");
    triage.questions ??= [];
    triage.done_when_problems ??= [];
    triage.split_into ??= [];
  }
  // Without the model step, a clean form is as far as triage can vouch.
  const ready = form.ok && (opts.formOnly ? true : Boolean(triage?.ready));
  upsertComment(repo, issue.number, triageComment({ form, triage }), cwd);
  setLabel("issue", issue.number, "needs-info", !ready, cwd);
  setLabel("issue", issue.number, "triaged", ready, cwd);
  log(`#${issue.number}: ${ready ? "ready" : "not ready"}${form.ok ? "" : " (form check)"}`);
  record({
    type: "triage",
    repo,
    issue: issue.number,
    ready,
    formOk: form.ok,
    kind: triage?.kind ?? null,
    costUsd: costUsd ?? null,
  });
  return { ready };
}
