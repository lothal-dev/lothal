// The local runner: turns labelled GitHub issues into pull requests from this machine.
// The script, not the agent, reads GitHub, pushes and opens the PR.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  comment,
  dispatchCi,
  ensureLabel,
  readyPasses,
  record,
  reportFailure,
  runBuilder,
  runUrl,
  setLabel,
  stagedChanges,
} from "./shared.ts";
import {
  branchName,
  buildPrompt,
  gateFiles,
  labelledAfterLastEdit,
  parseDoneWhen,
  prBody,
} from "./issue.ts";

export interface RunOptions {
  repoDir: string;
  issue?: number;
  label: string;
  dryRun: boolean;
  maxFixRounds: number;
  maxBudgetUsd: number;
  maxMinutes: number;
  /** Overrides intake.max_changed_lines in factory.yaml (default 200). */
  maxChangedLines?: number;
  model?: string;
}

const HOME = join(homedir(), ".lightsout");
const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function log(message: string): void {
  process.stdout.write(`lightsout: ${message}\n`);
}

/** Reads project.install, project.ready and intake.max_changed_lines from factory.yaml, without a YAML library. */
function projectCommands(dir: string): {
  install: string;
  ready: string;
  maxChangedLines?: number;
} {
  const path = join(dir, "factory.yaml");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const block = /^project:\s*$([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(text)?.[1] ?? "";
  const value = (key: string) => new RegExp(`^\\s+${key}:\\s*(.+)$`, "m").exec(block)?.[1]?.trim();
  const max = /^\s+max_changed_lines:\s*(\d+)\s*$/m.exec(text)?.[1];
  return {
    install: value("install") ?? "pnpm install",
    ready: value("ready") ?? "pnpm ready",
    maxChangedLines: max ? Number(max) : undefined,
  };
}

interface IssueData {
  number: number;
  title: string;
  body: string;
  lastEditedAt: string | null;
  labelledAt?: string;
  labelledBy?: string;
}

function fetchIssue(repo: string, n: number, label: string, cwd: string): IssueData {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){number title body lastEditedAt timelineItems(itemTypes:[LABELED_EVENT],last:50){nodes{... on LabeledEvent{createdAt label{name} actor{login}}}}}}}`;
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
  const labelled = (
    issue.timelineItems.nodes as Array<{
      createdAt: string;
      label: { name: string };
      actor: { login: string } | null;
    }>
  )
    .filter((event) => event.label?.name === label)
    .at(-1);
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    lastEditedAt: issue.lastEditedAt,
    labelledAt: labelled?.createdAt,
    labelledBy: labelled?.actor?.login,
  };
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

export function runLocal(opts: RunOptions): { issue: number; pr: number }[] {
  const opened: { issue: number; pr: number }[] = [];
  const repoDir = resolve(opts.repoDir);
  const repo = run(
    "gh",
    ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
    repoDir,
  );
  const base = run(
    "gh",
    ["repo", "view", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"],
    repoDir,
  );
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

  if (numbers.length === 0) {
    log(`no open issues labelled "${opts.label}" in ${repo}`);
    return opened;
  }

  ensureLabel("building", "1d76db", "The factory is building this issue", repoDir);
  for (const n of numbers) {
    let worktreeToClean: string | undefined;
    try {
      const issue = fetchIssue(repo, n, opts.label, repoDir);
      const branch = branchName(n);

      if (!issue.labelledAt || !issue.labelledBy) {
        log(`#${n}: no "${opts.label}" label event found, skipped`);
        continue;
      }
      const permission = permissionOf(repo, issue.labelledBy, repoDir);
      if (!WRITE_PERMISSIONS.has(permission)) {
        log(
          `#${n}: labelled by ${issue.labelledBy} (${permission}), who can't approve builds, skipped`,
        );
        continue;
      }
      if (!labelledAfterLastEdit(issue.lastEditedAt, issue.labelledAt)) {
        log(
          `#${n}: edited after the label went on. Remove and re-add the label to approve the new text. Skipped`,
        );
        continue;
      }
      const doneWhen = parseDoneWhen(issue.body);
      if (doneWhen.length === 0) {
        log(`#${n}: no "Done when" lines, skipped`);
        continue;
      }
      const openPrs = JSON.parse(
        run("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number"], repoDir),
      ) as unknown[];
      if (openPrs.length > 0) {
        log(`#${n}: a pull request from ${branch} is already open, skipped`);
        continue;
      }

      const started = Date.now();
      const runDir = join(
        HOME,
        "runs",
        repo.replace("/", "__"),
        `${n}-${new Date().toISOString().replaceAll(":", "-")}`,
      );
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "issue.md"), `# ${issue.title}\n\n${issue.body}\n`);

      const worktree = join(
        dirname(repoDir),
        ".lightsout-worktrees",
        `${repo.split("/")[1]}-issue-${n}`,
      );
      if (existsSync(worktree)) {
        log(`#${n}: worktree ${worktree} already exists, skipped`);
        continue;
      }
      run("git", ["fetch", "origin", base], repoDir);
      run("git", ["worktree", "add", "-b", branch, worktree, `origin/${base}`], repoDir);
      worktreeToClean = worktree;
      setLabel("issue", n, "building", true, repoDir);
      log(`#${n}: building in ${worktree}`);

      const { install, ready, maxChangedLines } = projectCommands(worktree);
      spawnSync(install, { shell: true, cwd: worktree, stdio: "inherit" });

      const builder = runBuilder(buildPrompt(issue), worktree, ready, runDir, opts);
      const result = builder;
      const agent = { status: builder.exitCode };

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
        run("git", ["worktree", "remove", "--force", worktree], repoDir);
        run("git", ["branch", "-D", branch], repoDir);
        worktreeToClean = undefined;
        log(`#${n}: the builder asked a question instead of building`);
        record({
          type: "question",
          repo,
          issue: n,
          costUsd: result.total_cost_usd ?? null,
          runDir,
        });
        continue;
      }

      const readyOk = readyPasses(ready, worktree);
      const { files: changed, lines: changedLines } = stagedChanges(worktree);
      const touched = gateFiles(changed);
      const summary = {
        issue: n,
        doneWhen,
        readyOk,
        changedLines,
        maxChangedLines: opts.maxChangedLines ?? maxChangedLines ?? 200,
        gateFilesTouched: touched,
        costUsd: result.total_cost_usd,
        turns: result.num_turns,
        minutes: (Date.now() - started) / 60000,
      };

      let prUrl: string | undefined;
      if (changed.length === 0) {
        log(`#${n}: the agent made no changes`);
        comment(
          "issue",
          n,
          `lightsout ran but made no changes.${runUrl() ? ` Run log: ${runUrl()}` : ""}`,
          repoDir,
        );
      } else if (opts.dryRun) {
        log(`#${n}: dry run, nothing pushed. Review the worktree: ${worktree}`);
        writeFileSync(join(runDir, "pr-body.md"), prBody(summary));
      } else {
        run("git", ["commit", "-m", `${issue.title} (#${n})`], worktree);
        run("git", ["push", "-u", "origin", branch], worktree);
        dispatchCi(branch, repoDir);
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
        log(`#${n}: opened ${prUrl}${readyOk ? "" : " as a draft, because ready failed"}`);
        comment("issue", n, `Built: ${prUrl}. Review and the gate follow.`, repoDir);
        opened.push({ issue: n, pr: Number(prUrl.split("/").at(-1)) });
        run("git", ["worktree", "remove", worktree], repoDir);
        worktreeToClean = undefined;
      }

      const runRecord = {
        at: new Date().toISOString(),
        type: "build",
        repo,
        issue: n,
        branch,
        dryRun: opts.dryRun,
        readyOk,
        changedLines,
        gateFilesTouched: touched,
        costUsd: result.total_cost_usd ?? null,
        turns: result.num_turns ?? null,
        agentError: result.is_error ?? agent.status !== 0,
        minutes: Number(summary.minutes.toFixed(1)),
        pr: prUrl ?? null,
        runDir,
      };
      mkdirSync(HOME, { recursive: true });
      appendFileSync(join(HOME, "runs.jsonl"), `${JSON.stringify(runRecord)}\n`);
    } catch (error) {
      reportFailure(n, "build", error, repoDir);
    } finally {
      setLabel("issue", n, "building", false, repoDir);
      if (worktreeToClean && !opts.dryRun) {
        try {
          run("git", ["worktree", "remove", "--force", worktreeToClean], repoDir);
        } catch {
          // Already gone.
        }
      }
    }
  }
  return opened;
}
