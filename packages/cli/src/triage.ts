// Triage: checks a new issue before a maintainer approves it for the factory.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { extractJson } from "./review-format.ts";
import { specText } from "./issue.ts";
import {
  formCheck,
  type IssueComment,
  keepOriginal,
  peopleReplies,
  TRIAGE_MARKER,
  triageComment,
  type Triage,
} from "./triage-rules.ts";
import {
  readFactory,
  errorText,
  defaultBranch,
  ensureLabel,
  log,
  newRunDir,
  record,
  repoName,
  run,
  runClaude,
  setLabel,
} from "./shared.ts";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../skills/triage-issue");
const SKILL = join(SKILL_DIR, "SKILL.md");
const REWRITE = join(SKILL_DIR, "REWRITE.md");

export interface TriageOptions {
  repoDir: string;
  issue: number;
  maxBudgetUsd: number;
  model?: string;
  /** Only the free form check, no model (for example when no Claude token is set). */
  formOnly?: boolean;
  /** Started by a reply on the issue: apply what people who can push answered, then triage. */
  fromReply?: boolean;
}

/** Reads the model's reply. Anything it left out counts as "not ready", never as ready. */
export function parseTriage(text: string): Triage {
  const raw = extractJson(text);
  const texts = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    ready: raw.ready === true,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    questions: texts(raw.questions),
    done_when_problems: (Array.isArray(raw.done_when_problems) ? raw.done_when_problems : [])
      .filter(
        (d): d is { line: string; problem: string } =>
          typeof d?.line === "string" && typeof d?.problem === "string",
      )
      .map((d) => ({ line: d.line, problem: d.problem })),
    size: raw.size === "split" ? "split" : "small",
    split_into: texts(raw.split_into),
    duplicate_of: typeof raw.duplicate_of === "number" ? raw.duplicate_of : null,
    kind: typeof raw.kind === "string" ? raw.kind : "",
  };
}

const TOOLS = ["--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch"];

/**
 * A reply from someone who can push, on an issue triage found not ready: the model rewrites the
 * body to say what the reply decided, since the build reads only the body. Returns the changes
 * made, or none when the replies don't change the issue (or there are none to read).
 */
function applyReplies(
  repo: string,
  issue: { number: number; title: string; body: string },
  opts: TriageOptions,
  cwd: string,
): { body: string; changes: string[]; costUsd?: number } {
  const comments = JSON.parse(
    run(
      "gh",
      ["api", `repos/${repo}/issues/${issue.number}/comments`, "--paginate", "--slurp"],
      cwd,
    ),
  ).flat() as (IssueComment & { updated_at: string })[];
  const mine = comments
    .filter((c) => c.user?.type === "Bot" && c.body.includes(TRIAGE_MARKER))
    .at(-1);
  if (!mine) return { body: issue.body, changes: [] };
  const replies = peopleReplies(comments, mine.updated_at);
  if (replies.length === 0) {
    log(
      `#${issue.number}: no reply from someone who can push since the last triage, nothing to apply`,
    );
    return { body: issue.body, changes: [] };
  }
  const prompt = [
    readFileSync(REWRITE, "utf8"),
    "## The issue",
    "<issue>",
    `# ${issue.title}`,
    "",
    specText(issue.body),
    "</issue>",
    "## What triage said",
    "<triage>",
    mine.body,
    "</triage>",
    "## Replies",
    ...replies.map((r) => `<reply from="${r.user?.login ?? "someone"}">\n${r.body}\n</reply>`),
    "Reply with the JSON object only.",
  ].join("\n\n");
  const args = [...TOOLS, "--max-budget-usd", String(opts.maxBudgetUsd)];
  if (opts.model) args.push("--model", opts.model);
  const reply = runClaude({
    prompt,
    args,
    cwd,
    minutes: 10,
    saveTo: join(newRunDir(repo, `triage-reply-${issue.number}`), "agent.json"),
  });
  if (reply.isError)
    throw new Error(`The triage session ended with an error: ${reply.result.slice(0, 300)}`);
  const raw = extractJson(reply.result);
  if (
    typeof raw.body !== "string" ||
    !raw.body.trim() ||
    raw.body.trim() === specText(issue.body).trim()
  ) {
    log(`#${issue.number}: the replies don't change the issue`);
    return { body: issue.body, changes: [], costUsd: reply.costUsd };
  }
  const body = keepOriginal(raw.body, issue.body);
  run("gh", ["issue", "edit", String(issue.number), "--body", body], cwd);
  const changes = (Array.isArray(raw.changes) ? raw.changes : []).filter(
    (c): c is string => typeof c === "string",
  );
  log(
    `#${issue.number}: updated the issue from ${replies.length} repl${replies.length === 1 ? "y" : "ies"}`,
  );
  return {
    body,
    changes: changes.length ? changes : ["Rewrote the issue from the reply."],
    costUsd: reply.costUsd,
  };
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

  let changes: string[] = [];
  let replyCost: number | undefined;
  if (opts.fromReply && !opts.formOnly) {
    const applied = applyReplies(repo, issue, opts, cwd);
    issue.body = applied.body;
    changes = applied.changes;
    replyCost = applied.costUsd;
  }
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
      specText(issue.body),
      "</issue>",
      "Other open issues:",
      others.join("\n") || "(none)",
      "Reply with the JSON object only.",
    ].join("\n\n");
    const runDir = newRunDir(repo, `triage-${issue.number}`);
    const args = [...TOOLS, "--max-budget-usd", String(opts.maxBudgetUsd)];
    if (opts.model) args.push("--model", opts.model);
    const reply = runClaude({
      prompt,
      args,
      cwd,
      minutes: 10,
      saveTo: join(runDir, "agent.json"),
    });
    costUsd = reply.costUsd;
    if (reply.isError)
      throw new Error(`The triage session ended with an error: ${reply.result.slice(0, 300)}`);
    triage = parseTriage(reply.result);
  }
  // Without the model step, a clean form is as far as triage can vouch.
  const ready = form.ok && (opts.formOnly ? true : Boolean(triage?.ready));
  const autoEligible = ready && canAutoBuild(repo, issue.number, cwd);
  upsertComment(
    repo,
    issue.number,
    triageComment({ form, triage, autoBuild: autoEligible, changes }),
    cwd,
  );
  setLabel("issue", issue.number, "needs-info", !ready, cwd);
  setLabel("issue", issue.number, "triaged", ready, cwd);
  log(`#${issue.number}: ${ready ? "ready" : "not ready"}${form.ok ? "" : " (form check)"}`);
  const autoBuilt = autoEligible ? startAutoBuild(issue.number, cwd) : false;
  record({
    type: "triage",
    repo,
    issue: issue.number,
    ready,
    formOk: form.ok,
    kind: triage?.kind ?? null,
    costUsd:
      costUsd === undefined && replyCost === undefined ? null : (costUsd ?? 0) + (replyCost ?? 0),
    fromReply: Boolean(opts.fromReply),
    changedFromReply: changes.length > 0,
    autoBuilt,
  });
  return { ready };
}

/**
 * With intake.auto_build: collaborators, a ready issue from someone with write access gets the
 * approval label and the factory starts. A label added with the Actions token doesn't start
 * workflows, so this starts the factory workflow itself, for the whole backlog (GitHub keeps only
 * one waiting run, so the one that runs must pick up every approved issue).
 */
function canAutoBuild(repo: string, n: number, cwd: string): boolean {
  let config;
  try {
    config = readFactory(cwd);
  } catch {
    return false;
  }
  if (config.autoBuild !== "collaborators") return false;
  const info = JSON.parse(
    run(
      "gh",
      ["api", `repos/${repo}/issues/${n}`, "--jq", "{a: .author_association, l: [.labels[].name]}"],
      cwd,
    ),
  ) as { a: string; l: string[] };
  if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(info.a)) {
    log(`#${n}: ready, but its author can't push, so a person adds ${config.label}`);
    return false;
  }
  return !info.l.some((l) => [config.label, "factory-failed", "building"].includes(l));
}

function startAutoBuild(n: number, cwd: string): boolean {
  const config = readFactory(cwd);
  setLabel("issue", n, config.label, true, cwd);
  try {
    run(
      "gh",
      ["workflow", "run", config.factoryWorkflow, "--ref", defaultBranch(cwd), "-f", "issue=0"],
      cwd,
    );
    log(`#${n}: approved automatically (auto_build), started ${config.factoryWorkflow}`);
  } catch (error) {
    log(
      `#${n}: labelled ${config.label}, but couldn't start ${config.factoryWorkflow} (${errorText(error).split("\n")[0]}); the next scheduled run picks it up`,
    );
  }
  return true;
}
