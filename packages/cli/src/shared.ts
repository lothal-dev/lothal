// Shared I/O helpers: shelling out, factory.yaml, the builder agent, labels, run records.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isTestFile, parseFactoryYaml, type FactoryConfig } from "./config.ts";

export const HOME = join(homedir(), ".lightsout");
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "../../../hooks/stop-ready.mjs");

/**
 * The Claude login the factory runs on. A token from `claude setup-token` (in LIGHTSOUT_CLAUDE_TOKEN or
 * ~/.lightsout/claude-token) wins over whatever account this machine's Claude Code is signed in to,
 * so the factory uses the subscription meant for it. The same token works as the GitHub Actions secret.
 */
export function claudeEnv(): Record<string, string> {
  const fromFile = join(HOME, "claude-token");
  const token =
    process.env.LIGHTSOUT_CLAUDE_TOKEN ??
    (existsSync(fromFile) ? readFileSync(fromFile, "utf8").trim() : "");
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

export function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
  }).trim();
}

export function log(message: string): void {
  process.stdout.write(`lightsout: ${message}\n`);
}

export function readFactory(dir: string): FactoryConfig {
  const path = join(dir, "factory.yaml");
  return parseFactoryYaml(existsSync(path) ? readFileSync(path, "utf8") : "");
}

export function repoName(cwd: string): string {
  return run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], cwd);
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
    .map((line) => JSON.parse(line));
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

export interface AgentResult {
  total_cost_usd?: number;
  num_turns?: number;
  is_error?: boolean;
  exitCode: number | null;
}

/** Runs the builder: Claude Code with the stop hook, no git writes, no network tools. */
export function runBuilder(
  prompt: string,
  worktree: string,
  ready: string,
  runDir: string,
  limits: AgentLimits,
): AgentResult {
  const settings = {
    hooks: { Stop: [{ hooks: [{ type: "command", command: `node "${HOOK}"`, timeout: 900 }] }] },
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
    "-p",
    prompt,
    "--output-format",
    "json",
    "--permission-mode",
    "acceptEdits",
    "--settings",
    JSON.stringify(settings),
    "--max-budget-usd",
    String(limits.maxBudgetUsd),
    "--no-session-persistence",
    "--strict-mcp-config",
  ];
  if (limits.model) args.push("--model", limits.model);
  const agent = spawnSync("claude", args, {
    cwd: worktree,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    timeout: limits.maxMinutes * 60 * 1000,
    env: {
      ...process.env,
      ...claudeEnv(),
      LIGHTSOUT_READY_CMD: ready,
      LIGHTSOUT_MAX_FIX_ROUNDS: String(limits.maxFixRounds),
      LIGHTSOUT_STATE_DIR: runDir,
    },
  });
  writeFileSync(join(runDir, "agent.json"), agent.stdout ?? "");
  try {
    return { ...JSON.parse(agent.stdout ?? "{}"), exitCode: agent.status };
  } catch {
    // Keep going: the ready check and the diff still tell us what happened.
    return { exitCode: agent.status };
  }
}

/** Runs the project's own ready check; the agent's word isn't enough. */
export function readyPasses(ready: string, cwd: string): boolean {
  return spawnSync(ready, { shell: true, cwd, stdio: "inherit" }).status === 0;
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

/**
 * Pushes made with GitHub Actions' own token don't start other workflows, so CI wouldn't run on
 * the factory's PRs. When LIGHTSOUT_DISPATCH_CI names the CI workflow, start it on the branch.
 */
export function dispatchCi(branch: string, cwd: string): void {
  const workflow = process.env.LIGHTSOUT_DISPATCH_CI;
  if (!workflow) return;
  run("gh", ["workflow", "run", workflow, "--ref", branch], cwd);
  log(`started ${workflow} on ${branch}`);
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

/** Reports a failed step on the issue, so a failure never goes unnoticed. */
export function reportFailure(issue: number, step: string, error: unknown, cwd: string): void {
  log(`#${issue}: ${step} failed: ${errorText(error)}`);
  try {
    ensureLabel("factory-failed", "b60205", "A factory run failed; see the comment", cwd);
    setLabel("issue", issue, "factory-failed", true, cwd);
    const link = runUrl();
    comment(
      "issue",
      issue,
      [
        `## lightsout: ${step} failed`,
        "",
        "```",
        errorText(error),
        "```",
        link ? `Run log: ${link}` : "",
        "",
        `To retry, remove and add the \`factory\` label.`,
      ].join("\n"),
      cwd,
    );
  } catch {
    // Reporting is best effort.
  }
}
