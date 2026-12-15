// Triage: checks a new issue before a maintainer approves it for the factory.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { extractJson } from "./review-format.ts";
import { formCheck, TRIAGE_MARKER, triageComment, type Triage } from "./triage-rules.ts";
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
      "--disallowedTools",
      "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
      "--max-budget-usd",
      String(opts.maxBudgetUsd),
    ];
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
  upsertComment(repo, issue.number, triageComment({ form, triage, autoBuild: autoEligible }), cwd);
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
    costUsd: costUsd ?? null,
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
