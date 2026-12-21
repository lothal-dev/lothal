// Shared I/O helpers: shelling out, factory.yaml, Claude sessions, worktrees, labels, run records.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isTestFile, parseFactoryYaml, type FactoryConfig } from "./config.ts";
import {
  earlierFailures,
  failureFingerprint,
  failureMarker,
  shouldGiveUp,
} from "./failure-rules.ts";

export const HOME = join(homedir(), ".lothal");
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "../../../hooks/stop-ready.mjs");
const GUARD = join(dirname(HOOK), "guard.mjs");

/**
 * The Claude login the factory runs on. A token from `claude setup-token` (in LOTHAL_CLAUDE_TOKEN or
 * ~/.lothal/claude-token) wins over whatever account this machine's Claude Code is signed in to,
 * so the factory uses the subscription meant for it. The same token works as the GitHub Actions secret.
 */
export function claudeEnv(): Record<string, string> {
  const fromFile = join(HOME, "claude-token");
  const raw =
    process.env.LOTHAL_CLAUDE_TOKEN || (existsSync(fromFile) ? readFileSync(fromFile, "utf8") : "");
  // A token copied from a wrapped terminal line can pick up spaces or line breaks.
  const token = raw.replace(/\s+/g, "");
  return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
}

/** Which Claude account the factory will use, for the log. */
export function claudeAccount(): string {
  try {
    const out = execFileSync("claude", ["auth", "status"], {
      encoding: "utf8",
      env: { ...process.env, ...claudeEnv() },
    });
    const status = JSON.parse(out) as {
      email?: string;
      orgName?: string;
      subscriptionType?: string;
      authMethod?: string;
    };
    return [status.email, status.orgName, status.subscriptionType, status.authMethod]
      .filter(Boolean)
      .join(", ");
  } catch {
    return "unknown";
  }
}

/** gh calls that only read, so repeating one after a failure is safe. */
export function isReadOnlyGh(args: string[]): boolean {
  const [a, b] = args;
  if (a === "api") {
    return !args.some((x) =>
      ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"].includes(x),
    );
  }
  return (
    ["view", "list", "status", "checks", "diff"].includes(b ?? "") &&
    ["pr", "issue", "repo", "run", "label", "secret", "workflow"].includes(a ?? "")
  );
}

/** GitHub outages and network blips, worth trying again. */
export function isTransient(message: string): boolean {
  return /HTTP 5\d\d|No server is currently available|ECONNRESET|ETIMEDOUT|EAI_AGAIN|TLS handshake timeout|connection reset|i\/o timeout|HTTP 429|secondary rate limit/i.test(
    message,
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const attempts = cmd === "gh" && isReadOnlyGh(args) ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync(cmd, args, {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 50 * 1024 * 1024,
      }).trim();
    } catch (error) {
      const text = errorText(error);
      if (attempt >= attempts || !isTransient(text)) throw error;
      const wait = 5000 * 3 ** (attempt - 1);
      log(
        `gh ${args.slice(0, 2).join(" ")}: ${text.split("\n")[0]!.slice(0, 120)}; trying again in ${wait / 1000}s`,
      );
      sleepSync(wait);
    }
  }
}

export function log(message: string): void {
  process.stdout.write(`lothal: ${message}\n`);
}

/** Reads and checks factory.yaml. Throws FactoryConfigError when the file can't be used. */
export function readFactory(dir: string): FactoryConfig {
  const path = join(dir, "factory.yaml");
  return parseFactoryYaml(existsSync(path) ? readFileSync(path, "utf8") : "");
}

export function repoName(cwd: string): string {
  return run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], cwd);
}

export function defaultBranch(cwd: string): string {
  return run(
    "gh",
    ["repo", "view", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"],
    cwd,
  );
}

export function repoRunsDir(repo: string): string {
  return join(HOME, "runs", repo.replace("/", "__"));
}

export function newRunDir(repo: string, name: string): string {
  const dir = join(repoRunsDir(repo), `${name}-${new Date().toISOString().replaceAll(":", "-")}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function record(entry: Record<string, unknown>): void {
  mkdirSync(HOME, { recursive: true });
  appendFileSync(
    join(HOME, "runs.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
  );
}

export function records(): Array<Record<string, any>> {
  const path = join(HOME, "runs.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, any>];
      } catch {
        // A line cut short by a killed run: skip it rather than lose the rest of the log.
        return [];
      }
    });
}

/** Creates the label if it doesn't exist yet. */
export function ensureLabel(name: string, color: string, description: string, cwd: string): void {
  try {
    run("gh", ["label", "create", name, "--color", color, "--description", description], cwd);
  } catch {
    // Already exists.
  }
}

export function comment(kind: "issue" | "pr", n: number, body: string, cwd: string): void {
  run("gh", [kind, "comment", String(n), "--body", body], cwd);
}

export interface AgentLimits {
  maxFixRounds: number;
  maxBudgetUsd: number;
  maxMinutes: number;
  model?: string;
}

export interface ClaudeReply {
  /** The session's final message. */
  result: string;
  costUsd?: number;
  turns?: number;
  isError: boolean;
  exitCode: number | null;
}

const SECRET_NAME =
  /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|API_?KEY|^ACTIONS_|^SSH_AUTH_SOCK$/i;
const CLAUDE_LOGIN = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/**
 * The environment a Claude session runs in. An agent can run any code (a test, `node -e`), so
 * tool permissions can't keep a secret from it: the runner's GitHub token and every other
 * variable that looks like a secret are left out, and only the Claude login is passed on.
 * The script, not the agent, talks to GitHub.
 */
export function agentEnv(
  extra: Record<string, string> = {},
  from: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...withoutSecrets(from, CLAUDE_LOGIN),
    ...claudeEnv(),
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

/** Every variable except those that look like secrets, apart from the ones named in `keep`. */
export function withoutSecrets(from: NodeJS.ProcessEnv, keep: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(from)) {
    if (!SECRET_NAME.test(name) || keep.includes(name)) env[name] = value;
  }
  return env;
}

/**
 * Runs one headless Claude Code session. The prompt goes in on standard input, because a command
 * line argument is limited to about 128 KB on Linux and a diff can be larger. Throws when the
 * session couldn't start, ran out of time or printed no result, saying which.
 */
export function runClaude(opts: {
  prompt: string;
  args: string[];
  cwd: string;
  minutes: number;
  /** Where to keep the session's raw output. */
  saveTo: string;
  env?: Record<string, string>;
}): ClaudeReply {
  const agent = spawnSync(
    "claude",
    [
      "-p",
      "Do the task given on standard input.",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--strict-mcp-config",
      ...opts.args,
    ],
    {
      cwd: opts.cwd,
      input: opts.prompt,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
      timeout: opts.minutes * 60 * 1000,
      env: agentEnv(opts.env),
    },
  );
  writeFileSync(opts.saveTo, agent.stdout ?? "");
  if (agent.error) {
    const code = (agent.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT")
      throw new Error(`Claude Code ran past ${opts.minutes} minutes and was stopped.`);
    if (code === "ENOENT") throw new Error("Claude Code isn't installed: no `claude` on the PATH.");
    throw new Error(`Claude Code couldn't run: ${agent.error.message}`);
  }
  let reply: { result?: unknown; total_cost_usd?: number; num_turns?: number; is_error?: boolean };
  try {
    reply = JSON.parse(agent.stdout);
  } catch {
    const said = `${agent.stderr ?? ""}${agent.stdout ?? ""}`
      .trim()
      .split("\n")
      .slice(-3)
      .join(" ");
    throw new Error(`Claude Code exited with status ${agent.status} and no result. ${said}`.trim());
  }
  return {
    result: typeof reply.result === "string" ? reply.result : "",
    costUsd: reply.total_cost_usd,
    turns: reply.num_turns,
    isError: reply.is_error === true || agent.status !== 0,
    exitCode: agent.status,
  };
}

/**
 * Runs the builder: Claude Code with the stop hook, no git writes, no network tools.
 * `ownSettings` is false when the checkout holds code nobody has reviewed yet (a PR's branch):
 * then the project's own Claude settings, and any hooks in them, are not loaded.
 */
export function runClaudeBuilder(
  prompt: string,
  worktree: string,
  ready: string,
  runDir: string,
  limits: AgentLimits,
  ownSettings = true,
): ClaudeReply {
  const settings = {
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: `node "${HOOK}"`, timeout: 900 }] }],
      PreToolUse: [
        {
          matcher: "Bash|Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: `node "${GUARD}"`, timeout: 30 }],
        },
      ],
    },
    permissions: {
      allow: [
        "Bash(pnpm:*)",
        "Bash(npx vp:*)",
        "Bash(node:*)",
        "Bash(git status:*)",
        "Bash(git diff:*)",
        "Bash(git log:*)",
        "Bash(ls:*)",
      ],
      deny: [
        "Bash(git push:*)",
        "Bash(git remote:*)",
        "Bash(git commit:*)",
        "Bash(gh:*)",
        "Bash(curl:*)",
        "Bash(wget:*)",
        "Read(./.env*)",
      ],
    },
  };
  const args = [
    "--permission-mode",
    "acceptEdits",
    "--settings",
    JSON.stringify(settings),
    "--max-budget-usd",
    String(limits.maxBudgetUsd),
  ];
  if (!ownSettings) args.push("--setting-sources", "user");
  if (limits.model) args.push("--model", limits.model);
  try {
    return runClaude({
      prompt,
      args,
      cwd: worktree,
      minutes: limits.maxMinutes,
      saveTo: join(runDir, "agent.json"),
      env: {
        LOTHAL_READY_CMD: ready,
        LOTHAL_MAX_FIX_ROUNDS: String(limits.maxFixRounds),
        LOTHAL_STATE_DIR: runDir,
      },
    });
  } catch (error) {
    // Keep going: the ready check and the diff still tell us what happened.
    log(`the builder stopped early: ${errorText(error)}`);
    return { result: "", isError: true, exitCode: null };
  }
}

/** Runs a project command (install, ready) in a shell, showing its output. True when it passed. */
export function shellPasses(command: string, cwd: string): boolean {
  return spawnSync(command, { shell: true, cwd, stdio: "inherit" }).status === 0;
}

/** Runs the project's own ready check; the agent's word isn't enough. */
export function readyPasses(ready: string, cwd: string): boolean {
  return shellPasses(ready, cwd);
}

/** Stages everything and returns the changed paths and line count. */
export function stagedChanges(cwd: string): { files: string[]; lines: number } {
  run("git", ["add", "-A"], cwd);
  const files = run("git", ["diff", "--cached", "--name-only"], cwd).split("\n").filter(Boolean);
  const lines = run("git", ["diff", "--cached", "--numstat"], cwd)
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => {
      const [added, removed, path] = line.split("\t");
      if (path && isTestFile(path)) return sum;
      return sum + (Number(added) || 0) + (Number(removed) || 0);
    }, 0);
  return { files, lines };
}

/** Where the runner keeps its checkouts: beside the repo, never inside it. */
export function worktreePath(repoDir: string, repo: string, name: string): string {
  return join(dirname(repoDir), ".lothal-worktrees", `${repo.split("/")[1]}-${name}`);
}

export function removeWorktree(repoDir: string, path: string): void {
  try {
    run("git", ["worktree", "remove", "--force", path], repoDir);
  } catch {
    // Not a worktree any more.
  }
  rmSync(path, { recursive: true, force: true });
  try {
    run("git", ["worktree", "prune"], repoDir);
  } catch {
    // Nothing to prune.
  }
}

/** A detached checkout of one commit, replacing whatever an interrupted run left at that path. */
export function detachedWorktree(repoDir: string, path: string, sha: string): void {
  removeWorktree(repoDir, path);
  run("git", ["worktree", "add", "--detach", path, sha], repoDir);
}

/**
 * Fetches a pull request's head by its number, which works for forks too and can't be confused
 * with a branch of the same name in this repo. Throws when the PR moved since it was read.
 */
export function fetchPrHead(repoDir: string, pr: number, expectedSha: string): void {
  run("git", ["fetch", "origin", `pull/${pr}/head`], repoDir);
  const fetched = run("git", ["rev-parse", "FETCH_HEAD"], repoDir);
  if (fetched !== expectedSha) {
    throw new Error(
      `PR #${pr} changed while the factory was working on it (read ${expectedSha.slice(0, 7)}, fetched ${fetched.slice(0, 7)}).`,
    );
  }
}

export function dispatchWorkflow(workflow: string, ref: string, cwd: string): void {
  run("gh", ["workflow", "run", workflow, "--ref", ref], cwd);
  log(`started ${workflow} on ${ref}`);
}

/**
 * Pushes made with GitHub Actions' own token don't start other workflows, so CI wouldn't run on
 * the factory's PRs. When LOTHAL_DISPATCH_CI names the CI workflow, start it on the branch.
 */
export function dispatchCi(branch: string, cwd: string): void {
  const workflow = process.env.LOTHAL_DISPATCH_CI;
  if (workflow) dispatchWorkflow(workflow, branch, cwd);
}

/** Link to the GitHub Actions run, when running there. */
export function runUrl(): string {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  return GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : "";
}

/** Adds or removes a label, ignoring "already there" and "not there". */
export function setLabel(
  kind: "issue" | "pr",
  n: number,
  label: string,
  on: boolean,
  cwd: string,
): void {
  try {
    run("gh", [kind, "edit", String(n), on ? "--add-label" : "--remove-label", label], cwd);
  } catch {
    // Missing label or already in that state: not worth failing a run over.
  }
}

export function errorText(error: unknown): string {
  const e = error as { message?: string; stderr?: string };
  return ((e.stderr || e.message || String(error)) + "").trim().split("\n").slice(-6).join("\n");
}

/**
 * Comments on an issue or PR written by the factory's own identity: the Actions bot, or the
 * logged-in user when run locally. Anyone can comment on a public repo, so only these count.
 */
export function trustedComments(
  repo: string,
  n: number,
  cwd: string,
): Array<{ author: string; body: string }> {
  const trusted = new Set(["github-actions[bot]"]);
  if (process.env.GITHUB_ACTIONS !== "true") {
    try {
      trusted.add(run("gh", ["api", "user", "--jq", ".login"], cwd));
    } catch {
      // No user login to trust: only the Actions bot's comments count.
    }
  }
  return (
    run(
      "gh",
      [
        "api",
        "--paginate",
        `repos/${repo}/issues/${n}/comments?per_page=100`,
        "--jq",
        ".[] | {author: .user.login, body} | @json",
      ],
      cwd,
    )
      .split("\n")
      .filter(Boolean)
      // gh prints each @json result as a raw line of JSON.
      .map((line) => JSON.parse(line) as { author: string; body: string })
      .filter((c) => trusted.has(c.author))
  );
}

/** Reports a failed step on the issue, so a failure never goes unnoticed. */
export function reportFailure(issue: number, step: string, error: unknown, cwd: string): void {
  log(`#${issue}: ${step} failed: ${errorText(error)}`);
  try {
    ensureLabel("factory-failed", "b60205", "A factory run failed; see the comment", cwd);
    setLabel("issue", issue, "factory-failed", true, cwd);
    const link = runUrl();
    const fingerprint = failureFingerprint(step, errorText(error));
    let earlier: string[] = [];
    try {
      const bodies = trustedComments(repoName(cwd), issue, cwd).map((c) => c.body);
      earlier = earlierFailures(bodies, fingerprint);
    } catch {
      // Can't read the history: treat it as a first failure.
    }
    const giveUp = shouldGiveUp(earlier.length);
    if (giveUp) {
      ensureLabel("needs-person", "d93f0b", "The factory gate wants a person to look", cwd);
      setLabel("issue", issue, "needs-person", true, cwd);
    }
    const runs = [...earlier, link].filter(Boolean).map((l) => `- ${l}`);
    comment(
      "issue",
      issue,
      [
        `## lothal: ${step} failed`,
        "",
        "```",
        errorText(error),
        "```",
        link ? `Run log: ${link}` : "",
        "",
        giveUp
          ? `This is failure ${earlier.length + 1} with the same cause, so the factory has stopped retrying it and wants a person to look. Runs:\n\n${runs.join("\n")}`
          : `To retry, remove and add the \`factory\` label.`,
        failureMarker(fingerprint, link),
      ].join("\n"),
      cwd,
    );
  } catch {
    // Reporting is best effort.
  }
}

/** How many tool calls the guard hook blocked in a run. */
export function blockedCount(runDir: string): number {
  const path = join(runDir, "blocked.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

/** Permissions that can push, and so approve a build. */
export const WRITE_PERMISSIONS = new Set(["admin", "maintain", "write"]);

/** A person's permission on the repository; "none" when GitHub won't say. */
export function permissionOf(repo: string, login: string, cwd: string): string {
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
