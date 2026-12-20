// The local runner: turns labelled GitHub issues into pull requests from this machine.
// The script, not the agent, reads GitHub, pushes and opens the PR.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cleanup } from "./cleanup.ts";
import { runBuilder } from "./builder.ts";
import { buildModel, protectedFiles, type BuildAgent, modelFor } from "./config.ts";
import {
  comment,
  defaultBranch,
  dispatchCi,
  dispatchWorkflow,
  ensureLabel,
  errorText,
  log,
  newRunDir,
  readFactory,
  readyPasses,
  record,
  removeWorktree,
  reportFailure,
  repoName,
  run,
  setLabel,
  shellPasses,
  stagedChanges,
  worktreePath,
  type AgentLimits,
  runUrl,
  blockedCount,
} from "./shared.ts";
import { parseSplitMarker } from "./split-rules.ts";
import { blockedReason } from "./blockers.ts";
import {
  approvalProblem,
  branchName,
  buildPrompt,
  parseDoneWhen,
  prBody,
  type Approval,
} from "./issue.ts";

export interface RunOptions extends AgentLimits {
  repoDir: string;
  /** Only this issue. Without it, every open issue that carries the label (the backlog). */
  issue?: number;
  label: string;
  dryRun: boolean;
  /** Overrides intake.max_changed_lines in factory.yaml (default 200). */
  maxChangedLines?: number;
  /**
   * The time limit of the job this run is part of, in minutes. The run stops taking new issues
   * when the next one might not finish inside it, instead of being killed half-way through one.
   */
  jobMinutes?: number;
  /** Called with each pull request as soon as it is open, before the next issue starts. */
  afterBuild?: (opened: Opened) => void;
}

export interface Opened {
  issue: number;
  pr: number;
  /** Opened as a draft, because ready failed. */
  draft: boolean;
}

const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);
/** Minutes kept back for the job's setup and its last steps, and allowed for one review and gate. */
const JOB_MARGIN = 10;
const AFTER_BUILD_MINUTES = 25;

interface IssueData extends Approval {
  number: number;
  title: string;
  body: string;
}

function fetchIssue(repo: string, n: number, label: string, cwd: string): IssueData {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){number title body state lastEditedAt author{login} labels(first:100){nodes{name}} timelineItems(itemTypes:[LABELED_EVENT,RENAMED_TITLE_EVENT],last:100){nodes{__typename ... on LabeledEvent{createdAt label{name} actor{login}} ... on RenamedTitleEvent{createdAt}}}}}}`;
  const out = JSON.parse(
    run(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `n=${n}`,
      ],
      cwd,
    ),
  );
  const issue = out.data.repository.issue;
  const events = issue.timelineItems.nodes as Array<{
    __typename: string;
    createdAt: string;
    label?: { name: string };
    actor?: { login: string } | null;
  }>;
  const lastLabel = (labelName: string) =>
    events.filter((e) => e.__typename === "LabeledEvent" && e.label?.name === labelName).at(-1);
  const labelled = lastLabel(label);
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    labels: (issue.labels.nodes as Array<{ name: string }>).map((l) => l.name),
    lastEditedAt: issue.lastEditedAt,
    renamedAt: events.filter((e) => e.__typename === "RenamedTitleEvent").at(-1)?.createdAt,
    failedAt: lastLabel("factory-failed")?.createdAt,
    labelledAt: labelled?.createdAt,
    labelledBy: labelled?.actor?.login,
    author: issue.author?.login,
  };
}

const isBot = (login: string | undefined) =>
  login === "github-actions" || login === "github-actions[bot]" || login === "app/github-actions";

/**
 * For a label the Actions bot added under auto_build, the person whose rights count: the author,
 * or for a part of a split (an issue the bot wrote) the person who asked for the split.
 */
export function autoApprover(
  issue: Pick<IssueData, "labelledBy" | "author" | "labels"> & { body?: string },
  autoBuild: "off" | "collaborators",
): string | undefined {
  if (
    !isBot(issue.labelledBy) ||
    autoBuild !== "collaborators" ||
    !issue.labels.includes("triaged")
  )
    return undefined;
  if (isBot(issue.author)) return parseSplitMarker(issue.body)?.by;
  return issue.author;
}

function permissionOf(repo: string, login: string, cwd: string): string {
  try {
    return run(
      "gh",
      ["api", `repos/${repo}/collaborators/${login}/permission`, "-q", ".permission"],
      cwd,
    );
  } catch {
    return "none";
  }
}

interface Context {
  opts: RunOptions;
  repoDir: string;
  repo: string;
  base: string;
}

/**
 * Builds one issue and opens its pull request. Returns nothing when the issue was skipped or
 * the build ended without a PR; throws when a step failed.
 */
function buildIssue(
  ctx: Context,
  issue: IssueData,
  doneWhen: string[],
  owner: string,
): Opened | undefined {
  const { opts, repoDir, repo, base } = ctx;
  const n = issue.number;
  const branch = branchName(n);
  const started = Date.now();
  const runDir = newRunDir(repo, String(n));
  writeFileSync(join(runDir, "issue.md"), `# ${issue.title}\n\n${issue.body}\n`);

  const worktree = worktreePath(repoDir, repo, `issue-${n}`);
  if (existsSync(worktree)) {
    log(
      `#${n}: ${worktree} is left from an earlier run. Look at it, then remove it with "git worktree remove --force". Skipped`,
    );
    return undefined;
  }
  run("git", ["fetch", "origin", base], repoDir);
  run("git", ["worktree", "prune"], repoDir);
  // -B: an earlier attempt may have left the branch behind; start it again from the base.
  run("git", ["worktree", "add", "-B", branch, worktree, `origin/${base}`], repoDir);
  let keepWorktree = false;
  try {
    setLabel("issue", n, "building", true, repoDir);
    setLabel("issue", n, "factory-failed", false, repoDir);
    setLabel("issue", n, "factory-paused", false, repoDir);
    log(`#${n}: building in ${worktree}`);

    const config = readFactory(worktree);
    if (!shellPasses(config.install, worktree)) throw new Error(`${config.install} failed`);
    const agent = config.agent;
    // A Claude short name (sonnet) means nothing to Copilot: it then uses its own default.
    const model = modelFor(
      agent,
      buildModel({
        flag: opts.model,
        labels: issue.labels,
        retry: Boolean(issue.failedAt),
        models: config.models,
      }),
    );
    if (agent === "copilot") log(`#${n}: building with GitHub Copilot CLI`);
    log(`#${n}: building with ${model ?? "the default model"}`);
    const builder = runBuilder(agent, buildPrompt(issue), worktree, config.ready, runDir, {
      ...opts,
      model,
    });

    // The builder may stop and ask instead of guessing.
    const questionPath = join(worktree, ".lightsout", "question.md");
    if (existsSync(questionPath)) {
      const question = readFileSync(questionPath, "utf8").trim();
      ensureLabel(
        "needs-info",
        "fbca04",
        "The factory has a question before it can build",
        repoDir,
      );
      run(
        "gh",
        ["issue", "edit", String(n), "--remove-label", opts.label, "--add-label", "needs-info"],
        repoDir,
      );
      comment(
        "issue",
        n,
        `## lightsout has a question\n\n${question}\n\nAnswer by editing the issue, then add the \`${opts.label}\` label again.`,
        repoDir,
      );
      log(`#${n}: the builder asked a question instead of building`);
      record({ type: "question", repo, issue: n, costUsd: builder.costUsd ?? null, runDir });
      return undefined;
    }

    const readyOk = builder.readyOk ?? readyPasses(config.ready, worktree);
    const { files: changed, lines: changedLines } = stagedChanges(worktree);
    const touched = protectedFiles(changed, config.neverAuto);
    const summary = {
      issue: n,
      doneWhen,
      readyOk,
      changedLines,
      maxChangedLines: opts.maxChangedLines ?? config.maxChangedLines,
      gateFilesTouched: touched,
      costUsd: builder.costUsd,
      turns: builder.turns,
      minutes: (Date.now() - started) / 60000,
    };

    let opened: Opened | undefined;
    let prUrl: string | undefined;
    if (changed.length === 0) {
      // Reported as a failure, so a backlog run doesn't build it again until someone re-approves it.
      if (opts.dryRun) log(`#${n}: dry run, and the builder made no changes`);
      else {
        const kind = builder.isError ? failureKind(builder.result ?? "") : "other";
        if (kind === "usage" || kind === "transient") {
          // Not this issue's fault: pause it, and the next run (or the hourly sweep) tries again.
          pauseIssue(n, noChangeReason(builder, agent), repoDir);
          throw new StopBacklog(noChangeReason(builder, agent).split("\n")[0]!);
        }
        reportFailure(n, "build", new Error(noChangeReason(builder, agent)), repoDir);
        // A rejected token fails every issue the same way: stop instead.
        if (kind === "auth") throw new StopBacklog(`${agentName(agent)} rejected the token`);
      }
    } else if (opts.dryRun) {
      log(`#${n}: dry run, nothing pushed. Review the worktree: ${worktree}`);
      writeFileSync(join(runDir, "pr-body.md"), prBody(summary));
      keepWorktree = true;
    } else {
      run("git", ["commit", "-m", `${issue.title} (#${n})`], worktree);
      // An earlier attempt may have pushed this branch. No PR is open from it (checked before
      // the build), so replace it, but only if it is still where we just saw it.
      const remote =
        run("git", ["ls-remote", "origin", `refs/heads/${branch}`], repoDir).split(/\s/)[0] ?? "";
      run(
        "git",
        ["push", `--force-with-lease=refs/heads/${branch}:${remote}`, "-u", "origin", branch],
        worktree,
      );
      const prArgs = [
        "pr",
        "create",
        "--head",
        branch,
        "--base",
        base,
        "--title",
        issue.title,
        "--body",
        prBody(summary),
      ];
      if (!readyOk) prArgs.push("--draft");
      prUrl = run("gh", prArgs, worktree);
      opened = { issue: n, pr: Number(prUrl.split("/").at(-1)), draft: !readyOk };
      log(`#${n}: opened ${prUrl}${readyOk ? "" : " as a draft, because ready failed"}`);
      // The person who approved the issue owns the PR: the gate asks them when it needs a person.
      try {
        run("gh", ["pr", "edit", String(opened.pr), "--add-assignee", owner], worktree);
        log(`#${n}: assigned to ${owner}`);
      } catch (error) {
        log(`#${n}: couldn't assign the PR to ${owner}: ${errorText(error).split("\n")[0]}`);
      }
      comment("issue", n, `Built: ${prUrl}. Review and the gate follow.`, repoDir);
      // After the PR exists: if CI can't be started, the PR is still there for a person to see.
      try {
        dispatchCi(branch, repoDir);
      } catch (error) {
        log(`#${n}: couldn't start CI on ${branch}: ${errorText(error)}`);
        comment(
          "pr",
          opened.pr,
          `lightsout couldn't start CI on this branch, so the gate will ask for a person.\n\n\`\`\`\n${errorText(error)}\n\`\`\``,
          repoDir,
        );
      }
    }

    record({
      type: "build",
      repo,
      issue: n,
      branch,
      dryRun: opts.dryRun,
      readyOk,
      changedLines,
      gateFilesTouched: touched,
      costUsd: builder.costUsd ?? null,
      turns: builder.turns ?? null,
      agentError: builder.isError,
      agent,
      model: model ?? null,
      blocked: blockedCount(runDir),
      minutes: Number(summary.minutes.toFixed(1)),
      pr: prUrl ?? null,
      runDir,
    });
    return opened;
  } finally {
    setLabel("issue", n, "building", false, repoDir);
    if (!keepWorktree) {
      removeWorktree(repoDir, worktree);
      try {
        run("git", ["branch", "-D", branch], repoDir);
      } catch {
        // Already gone.
      }
    }
  }
}

/** The open pull request from an issue's factory branch, if there is one. */
function openPr(branch: string, cwd: string): (Opened & { gated: boolean }) | undefined {
  const [pr] = JSON.parse(
    run(
      "gh",
      ["pr", "list", "--head", branch, "--state", "open", "--json", "number,isDraft,labels"],
      cwd,
    ),
  ) as Array<{ number: number; isDraft: boolean; labels: { name: string }[] }>;
  if (!pr) return undefined;
  return {
    issue: 0,
    pr: pr.number,
    draft: pr.isDraft,
    gated: pr.labels.some((l) => ["would-merge", "needs-person"].includes(l.name)),
  };
}

export function runLocal(opts: RunOptions): Opened[] {
  const opened: Opened[] = [];
  const runStarted = Date.now();
  const repoDir = resolve(opts.repoDir);
  const repo = repoName(repoDir);
  const base = defaultBranch(repoDir);
  const ctx: Context = { opts, repoDir, repo, base };
  const numbers = opts.issue
    ? [opts.issue]
    : (
        JSON.parse(
          run(
            "gh",
            [
              "issue",
              "list",
              "--label",
              opts.label,
              "--state",
              "open",
              "--json",
              "number",
              "--limit",
              "20",
            ],
            repoDir,
          ),
        ) as Array<{ number: number }>
      ).map((i) => i.number);

  // A backlog run holds the factory's queue: tidy up what earlier runs left before building.
  if (!opts.issue && !opts.dryRun) {
    try {
      cleanup(repoDir);
    } catch (error) {
      log(`cleanup skipped: ${errorText(error).split("\n")[0]}`);
    }
  }
  if (numbers.length === 0) {
    log(`no open issues labelled "${opts.label}" in ${repo}`);
    return opened;
  }

  ensureLabel("building", "1d76db", "The factory is building this issue", repoDir);
  let worked = 0;
  const left: number[] = [];
  for (const n of numbers) {
    try {
      const issue = fetchIssue(repo, n, opts.label, repoDir);
      const problem = approvalProblem(issue, opts.label, !opts.issue);
      if (problem) {
        log(`#${n}: skipped: ${problem}`);
        continue;
      }
      // With intake.auto_build, triage adds the label as the Actions bot. That counts as approval only
      // when triage found the issue ready and its author can push.
      const approver = autoApprover(issue, readFactory(repoDir).autoBuild) ?? issue.labelledBy!;
      const permission = permissionOf(repo, approver, repoDir);
      if (!WRITE_PERMISSIONS.has(permission)) {
        log(`#${n}: approved by ${approver} (${permission}), who can't approve builds, skipped`);
        continue;
      }
      const doneWhen = parseDoneWhen(issue.body);
      if (doneWhen.length === 0) {
        log(`#${n}: no "Done when" lines, skipped`);
        continue;
      }
      const blocked = blockedReason(repo, n, issue.body, repoDir);
      if (blocked) {
        log(`#${n}: ${blocked}, skipped`);
        continue;
      }

      const existing = openPr(branchName(n), repoDir);
      if (existing?.gated || (existing && (opts.dryRun || !opts.afterBuild))) {
        log(`#${n}: pull request #${existing.pr} is already open, skipped`);
        continue;
      }
      // The first issue always runs; later ones only if they can finish inside the job.
      const minutesLeft = opts.jobMinutes
        ? opts.jobMinutes - JOB_MARGIN - (Date.now() - runStarted) / 60000
        : Infinity;
      if (worked > 0 && minutesLeft < opts.maxMinutes + AFTER_BUILD_MINUTES) {
        left.push(n);
        continue;
      }

      worked += 1;
      // An earlier run opened the PR and was stopped before the gate: carry on from there.
      const pr = existing
        ? { issue: n, pr: existing.pr, draft: existing.draft }
        : buildIssue(ctx, issue, doneWhen, approver);
      if (existing) log(`#${n}: pull request #${existing.pr} was never gated, carrying on with it`);
      if (pr) {
        opened.push(pr);
        opts.afterBuild?.(pr);
      }
    } catch (error) {
      if (error instanceof StopBacklog) {
        const rest = numbers.slice(numbers.indexOf(n) + 1);
        log(
          `stopping: ${error.message}${rest.length ? `. Not started: ${rest.map((x) => `#${x}`).join(", ")}` : ""}`,
        );
        break;
      }
      reportFailure(n, "build", error, repoDir);
    }
  }
  if (left.length > 0) {
    log(`out of time in this job: ${left.map((n) => `#${n}`).join(", ")} left for the next run`);
    continueInNewRun(base, repoDir);
  }
  return opened;
}

/** In GitHub Actions, starts the calling workflow again so the rest of the backlog gets built. */
function continueInNewRun(base: string, cwd: string): void {
  const workflow = /\.github\/workflows\/([^@]+)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? "")?.[1];
  if (process.env.GITHUB_ACTIONS !== "true" || !workflow) return;
  try {
    dispatchWorkflow(workflow, base, cwd);
  } catch (error) {
    log(`couldn't start ${workflow} again: ${errorText(error)}. Start it by hand.`);
  }
}

/** Ends a backlog run early: whatever stopped this issue would stop the rest too. */
export class StopBacklog extends Error {}

export type FailureKind = "auth" | "usage" | "transient" | "other";

/** What kind of failure the agent's error text describes. */
export function failureKind(said: string): FailureKind {
  if (/\b401\b|authenticat|token is invalid|invalid.*token|expired/i.test(said)) return "auth";
  if (/usage limit|limit reached|rate limit|\b429\b|quota/i.test(said)) return "usage";
  if (/overloaded|\b5\d\d\b|ECONNRESET|ETIMEDOUT|network|socket hang up|timed out/i.test(said))
    return "transient";
  return "other";
}

/** Labels the issue factory-paused, commenting only the first time, so hourly retries stay quiet. */
function pauseIssue(n: number, reason: string, cwd: string): void {
  log(`#${n}: paused: ${reason.split("\n")[0]}`);
  try {
    const labels = run(
      "gh",
      ["issue", "view", String(n), "--json", "labels", "--jq", '[.labels[].name] | join(",")'],
      cwd,
    ).split(",");
    ensureLabel(
      "factory-paused",
      "c2e0c6",
      "Waiting on a usage limit or an outage; retried automatically",
      cwd,
    );
    setLabel("issue", n, "factory-paused", true, cwd);
    if (!labels.includes("factory-paused")) {
      const link = runUrl();
      comment(
        "issue",
        n,
        [
          "## lightsout: paused",
          "",
          reason,
          "",
          "This isn't a problem with the issue. The next factory run (or the hourly sweep, if it's on) tries again by itself.",
          link ? `Run log: ${link}` : "",
        ].join("\n"),
        cwd,
      );
    }
  } catch {
    // Best effort: the run log has the reason.
  }
}

function agentName(agent: BuildAgent): string {
  return agent === "copilot" ? "Copilot" : "Claude";
}

/** Why the builder produced nothing: the agent's own error when it failed, so a bad token is obvious. */
export function noChangeReason(
  builder: { isError: boolean; result?: string },
  agent: BuildAgent = "claude-code",
): string {
  if (!builder.isError) return "The builder made no changes.";
  const said = (builder.result ?? "").trim();
  const kind = failureKind(said);
  const name = agentName(agent);
  if (kind === "auth" && agent === "copilot") {
    return `Copilot rejected the token: ${said}\nMake a fine-grained personal access token with the "Copilot Requests" permission and set it again as the COPILOT_GITHUB_TOKEN secret.`;
  }
  if (kind === "auth") {
    return `Claude rejected the token: ${said}\nMake a new one with \`claude setup-token\` (signed in to the right account) and set it again as the CLAUDE_CODE_OAUTH_TOKEN secret, pasted as one line.`;
  }
  if (kind === "usage") return `${name}'s usage limit was reached: ${said}`;
  if (kind === "transient") return `${name} or the network had a temporary problem: ${said}`;
  return said
    ? `The builder stopped with an error: ${said}`
    : "The builder stopped with an error and made no changes.";
}
