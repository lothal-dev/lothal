// Triage: checks a new issue before a maintainer approves it for the factory.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { extractJson } from "./review-format.ts";
import { QUESTION_MARKER, specText } from "./issue.ts";
import { openBlockers } from "./blockers.ts";
import { createParts } from "./split.ts";
import {
  type Part,
  parseParts,
  parseSplitMarker,
  splitAskedBy,
  splitComment,
  isActionsBot,
} from "./split-rules.ts";
import {
  CAN_PUSH,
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
  permissionOf,
  WRITE_PERMISSIONS,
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
  /** A part of a split: never split again. */
  isPart?: boolean;
  /** For a part: the person whose reply (or issue, under auto_split) asked for the split. */
  requestedBy?: string;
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

type IssueText = { number: number; title: string; body: string };

/** Asks the model to apply replies to the issue: a new body, or the parts of a split. */
function askRewrite(
  repo: string,
  issue: IssueText,
  triageText: string,
  replies: { from: string; body: string }[],
  opts: TriageOptions,
  cwd: string,
): { raw: Record<string, unknown>; costUsd?: number } {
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
    triageText,
    "</triage>",
    "## Replies",
    ...replies.map((r) => `<reply from="${r.from}">\n${r.body}\n</reply>`),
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
  return { raw: extractJson(reply.result), costUsd: reply.costUsd };
}

interface Applied {
  body: string;
  changes: string[];
  /** The parts of a split the reply asked for, and who asked. */
  parts: Part[];
  by?: string;
  costUsd?: number;
  /** No triage comment or question from the bot: Lothal never triaged this issue. */
  untriaged?: boolean;
}

/**
 * A reply from someone who can push, on an issue triage found not ready: the model rewrites the
 * body to say what the reply decided, since the build reads only the body, or returns the parts
 * when the reply asks for a split. Nothing changes when the replies don't decide anything.
 */
function applyReplies(repo: string, issue: IssueText, opts: TriageOptions, cwd: string): Applied {
  const none: Applied = { body: issue.body, changes: [], parts: [] };
  const comments = JSON.parse(
    run(
      "gh",
      ["api", `repos/${repo}/issues/${issue.number}/comments`, "--paginate", "--slurp"],
      cwd,
    ),
  ).flat() as (IssueComment & { updated_at: string })[];
  // What Lothal said last: its triage comment, or the builder's question after a build.
  const mine = comments
    .filter(
      (c) =>
        c.user?.type === "Bot" &&
        (c.body.includes(TRIAGE_MARKER) || c.body.includes(QUESTION_MARKER)),
    )
    .at(-1);
  if (!mine) return { ...none, untriaged: true };
  const replies = peopleReplies(comments, mine.updated_at);
  if (replies.length === 0) {
    log(
      `#${issue.number}: no reply from someone who can push since the last triage, nothing to apply`,
    );
    return none;
  }
  const { raw, costUsd } = askRewrite(
    repo,
    issue,
    mine.body,
    replies.map((r) => ({ from: r.user?.login ?? "someone", body: r.body })),
    opts,
    cwd,
  );
  // The parts' builds count this person's approval, so check what they can really do: an org
  // member who replied may only have read access.
  const by = splitAskedBy(
    replies.map((r) => ({ login: r.user?.login ?? "", body: r.body })),
    (login) => login !== "" && WRITE_PERMISSIONS.has(permissionOf(repo, login, cwd)),
  );
  const parts = opts.isPart ? [] : parseParts(raw.split_into);
  if (parts.length > 0) return { ...none, parts, by, costUsd };
  if (
    typeof raw.body !== "string" ||
    !raw.body.trim() ||
    raw.body.trim() === specText(issue.body).trim()
  ) {
    log(`#${issue.number}: the replies don't change the issue`);
    return { ...none, costUsd };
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
    ...none,
    body,
    changes: changes.length ? changes : ["Rewrote the issue from the reply."],
    costUsd,
  };
}

/**
 * Creates the parts as sub-issues, says so on the original (which no longer needs info and isn't
 * built itself), then triages each part. A part built later counts the approval of the person
 * who asked for the split, or of the original's author under auto_split.
 */
function split(
  repo: string,
  issue: IssueText,
  parts: Part[],
  by: string,
  opts: TriageOptions,
  cwd: string,
  auto = false,
): void {
  const made = createParts(
    repo,
    issue.number,
    parts,
    by,
    cwd,
    openBlockers(repo, issue.number, issue.body, cwd),
  );
  upsertComment(
    repo,
    issue.number,
    `${TRIAGE_MARKER}\n## Lothal triage\n\n${splitComment(issue.number, made, auto)}`,
    cwd,
  );
  setLabel("issue", issue.number, "needs-info", false, cwd);
  setLabel("issue", issue.number, "triaged", false, cwd);
  record({ type: "triage-split", repo, issue: issue.number, parts: made.map((m) => m.number), by });
  for (const m of made) {
    try {
      triageIssue({ ...opts, issue: m.number, fromReply: false, isPart: true, requestedBy: by });
    } catch (error) {
      log(`#${m.number}: triage failed: ${errorText(error).split("\n")[0]}`);
    }
  }
}

/** True when the issue has sub-issues, so it was split (by triage or by a person). */
function hasSubIssues(repo: string, n: number, cwd: string): boolean {
  try {
    const count = run("gh", ["api", `repos/${repo}/issues/${n}/sub_issues`, "--jq", "length"], cwd);
    return Number(count) > 0;
  } catch {
    // No sub-issues API on this host or plan, so nothing was split through it.
    return false;
  }
}

/** Under auto_split, the author of an issue triage found too big, if they can push. */
function autoSplitBy(repo: string, n: number, cwd: string): string | undefined {
  let config;
  try {
    config = readFactory(cwd);
  } catch {
    return undefined;
  }
  if (config.autoSplit !== "collaborators") return undefined;
  const info = JSON.parse(
    run(
      "gh",
      ["api", `repos/${repo}/issues/${n}`, "--jq", "{a: .author_association, u: .user.login}"],
      cwd,
    ),
  ) as { a: string; u: string };
  return CAN_PUSH.includes(info.a) ? info.u : undefined;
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
      // The bot's own comment only, as applyReplies reads it: anyone can post the hidden marker.
      `.[] | select(.user.type == "Bot" and (.body | contains("${TRIAGE_MARKER}"))) | .id`,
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
    run(
      "gh",
      ["issue", "view", String(opts.issue), "--json", "number,title,body,state,author"],
      cwd,
    ),
  ) as {
    number: number;
    title: string;
    body: string;
    state: string;
    author?: { login: string };
  };
  if (issue.state !== "OPEN") {
    log(`#${issue.number}: closed, not triaged`);
    return { ready: false };
  }
  // A part stays a part when triage runs on it again later (an edit, a reply): it is never split
  // again, and the person who asked for the split still counts for auto_build.
  const marker = isActionsBot(issue.author?.login) ? parseSplitMarker(issue.body) : undefined;
  if (marker) opts = { ...opts, isPart: true, requestedBy: opts.requestedBy ?? marker.by };
  // The original of a split is done with triage: its parts are triaged on their own, and running
  // triage on it again (an edit, a reply) would split it a second time.
  if (!opts.isPart && hasSubIssues(repo, issue.number, cwd)) {
    log(`#${issue.number}: already split into sub-issues, not triaged again`);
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
    if (applied.untriaged) {
      // needs-info may be the project's own label: a comment there isn't an answer to Lothal.
      log(`#${issue.number}: Lothal hasn't triaged this issue, so a reply doesn't start triage`);
      return { ready: false };
    }
    if (applied.parts.length > 0 && !applied.by)
      log(
        `#${issue.number}: a reply asked for a split, but nobody who replied can push, so no split`,
      );
    if (applied.parts.length > 0 && applied.by) {
      split(repo, issue, applied.parts, applied.by, opts, cwd);
      return { ready: false };
    }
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
      // A split triages its parts one after another in the same job: keep them inside its timeout.
      minutes: opts.isPart ? 4 : 10,
      saveTo: join(runDir, "agent.json"),
    });
    costUsd = reply.costUsd;
    if (reply.isError)
      throw new Error(`The triage session ended with an error: ${reply.result.slice(0, 300)}`);
    triage = parseTriage(reply.result);
  }
  // Too big, and auto_split trusts the author: split it now rather than asking.
  if (triage && !triage.ready && triage.size === "split" && !opts.isPart && !opts.formOnly) {
    const by = autoSplitBy(repo, issue.number, cwd);
    if (by) {
      const suggested = triageComment({ form, triage });
      const asked = askRewrite(
        repo,
        issue,
        suggested,
        [{ from: "auto_split", body: "Split it into the smaller issues triage suggested." }],
        opts,
        cwd,
      );
      const parts = parseParts(asked.raw.split_into);
      if (parts.length > 0) {
        split(repo, issue, parts, by, opts, cwd, true);
        return { ready: false };
      }
      log(`#${issue.number}: auto_split found no usable parts, asking instead`);
    }
  }
  // Without the model step, a clean form is as far as triage can vouch.
  const ready = form.ok && (opts.formOnly ? true : Boolean(triage?.ready));
  const autoEligible = ready && canAutoBuild(repo, issue.number, cwd, opts.requestedBy);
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
function canAutoBuild(repo: string, n: number, cwd: string, requestedBy?: string): boolean {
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
  // A part of a split is the bot's issue; the person who asked for the split was checked already.
  if (!requestedBy && !CAN_PUSH.includes(info.a)) {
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
