// The builder agent, chosen by build.agent in factory.yaml. Claude Code checks `ready` itself
// with a Stop hook; GitHub Copilot CLI has none, so the runner checks and sends it back.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildAgent } from "./config.ts";
import {
  HOME,
  log,
  run,
  runClaudeBuilder,
  withoutSecrets,
  type AgentLimits,
  type ClaudeReply,
} from "./shared.ts";

export interface BuilderReply extends ClaudeReply {
  /** Set when the runner already ran `ready` as the last step of the build. */
  readyOk?: boolean;
}

export function runBuilder(
  agent: BuildAgent,
  prompt: string,
  worktree: string,
  ready: string,
  runDir: string,
  limits: AgentLimits,
): BuilderReply {
  if (agent === "copilot") return runCopilotBuilder(prompt, worktree, ready, runDir, limits);
  return runClaudeBuilder(prompt, worktree, ready, runDir, limits);
}

/** The Copilot token: LOTHAL_COPILOT_TOKEN or ~/.lothal/copilot-token, without stray spaces. */
export function copilotToken(from: NodeJS.ProcessEnv = process.env): string {
  const file = join(HOME, "copilot-token");
  const raw = from.LOTHAL_COPILOT_TOKEN || (existsSync(file) ? readFileSync(file, "utf8") : "");
  return raw.replace(/\s+/g, "");
}

/**
 * A Copilot session's environment: no GitHub token (Copilot would fall back to GH_TOKEN and
 * GITHUB_TOKEN), no Claude login, no other secrets; only the Copilot token.
 */
export function copilotEnv(
  token: string,
  from: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = withoutSecrets(from, ["COPILOT_GITHUB_TOKEN"]);
  if (token) env.COPILOT_GITHUB_TOKEN = token;
  // Copilot CLI can fall back to the gh CLI's stored login (on a laptop, the user's own). An empty
  // gh config folder leaves it nothing to find, so its only credential is the Copilot token.
  return { ...env, GH_CONFIG_DIR: emptyGhConfig(), GIT_TERMINAL_PROMPT: "0" };
}

let ghConfig: string | undefined;
function emptyGhConfig(): string {
  ghConfig ??= mkdtempSync(join(tmpdir(), "lothal-gh-"));
  return ghConfig;
}

/**
 * Tools a reviewing Copilot session may not use: it reads files and nothing else. No shell, no
 * writes, and not the built-in GitHub tools.
 */
export const COPILOT_READ_ONLY = ["write", "shell", "github-mcp-server"];

/** Tools the Copilot session may not use. It also has no GitHub token to push with. */
export const COPILOT_DENIED = [
  "shell(git push)",
  "shell(git commit)",
  "shell(git remote)",
  "shell(gh)",
  "shell(curl)",
  "shell(wget)",
];

/**
 * The Copilot CLI command line, kept in one place: check it against `copilot --help` when the CLI
 * changes. The prompt is an argument, and Linux limits one argument to about 128 KB.
 */
export function copilotArgs(
  prompt: string,
  opts: { model?: string; readOnly?: boolean } = {},
): string[] {
  if (Buffer.byteLength(prompt) > 100_000)
    throw new Error("The task is too long for Copilot's -p argument.");
  const denied = opts.readOnly ? COPILOT_READ_ONLY : COPILOT_DENIED;
  return [
    "-p",
    prompt,
    "--allow-all-tools",
    ...denied.flatMap((t) => ["--deny-tool", t]),
    ...(opts.model ? ["--model", opts.model] : []),
    // A reviewer reads no AGENTS.md, CLAUDE.md or GEMINI.md from the PR it reviews, and prints
    // only its answer (no narration or tool lines around the JSON).
    ...(opts.readOnly ? ["--no-custom-instructions", "-s"] : []),
  ];
}

/** What the builder is told after `ready` failed. Each Copilot session starts fresh, so it repeats the task. */
export function fixRoundPrompt(
  task: string,
  ready: string,
  output: string,
  round: number,
  max: number,
): string {
  return [
    `\`${ready}\` failed after your work (fix round ${round} of ${max}). Your changes are still in the working tree.`,
    "Fix the cause. Don't weaken, skip or delete tests or lint rules.",
    "",
    "<ready-output>",
    output.slice(-4000),
    "</ready-output>",
    "",
    "The task was:",
    "",
    task,
  ].join("\n");
}

/**
 * Runs the builder, then `ready`; on a failure sends the builder back with the output, up to
 * maxFixRounds times and only while time is left. Stops at once on an agent error or a question.
 */
export function fixLoop<R extends { isError: boolean }>(opts: {
  prompt: string;
  ready: string;
  maxFixRounds: number;
  /** When the whole build must end, in ms since the epoch. */
  deadline: number;
  now?: () => number;
  session: (prompt: string, minutes: number) => R;
  check: () => { ok: boolean; output: string };
  asked: () => boolean;
}): { reply: R; readyOk?: boolean; rounds: number } {
  const minutesLeft = () => (opts.deadline - (opts.now ?? Date.now)()) / 60000;
  let reply = opts.session(opts.prompt, minutesLeft());
  for (let rounds = 0; ; rounds++) {
    if (reply.isError || opts.asked()) return { reply, rounds };
    const result = opts.check();
    if (result.ok) return { reply, readyOk: true, rounds };
    if (rounds >= opts.maxFixRounds || minutesLeft() < 1) return { reply, readyOk: false, rounds };
    const prompt = fixRoundPrompt(
      opts.prompt,
      opts.ready,
      result.output,
      rounds + 1,
      opts.maxFixRounds,
    );
    reply = opts.session(prompt, minutesLeft());
  }
}

export function copilotSession(
  args: string[],
  cwd: string,
  minutes: number,
  saveTo: string,
  env: NodeJS.ProcessEnv,
): ClaudeReply {
  const agent = spawnSync("copilot", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
    timeout: Math.max(minutes, 1) * 60 * 1000,
  });
  appendFileSync(saveTo, `${agent.stdout ?? ""}\n${agent.stderr ?? ""}\n----\n`);
  const code = (agent.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT")
    return { result: `Copilot ran out of time and was stopped.`, isError: true, exitCode: null };
  if (code === "ENOENT")
    return {
      result: "Copilot CLI isn't installed: no `copilot` on the PATH.",
      isError: true,
      exitCode: null,
    };
  const out = (agent.stdout ?? "").trim();
  const said = `${agent.stderr ?? ""}\n${out}`.trim().split("\n").slice(-3).join(" ");
  return {
    result: agent.status === 0 ? out : said,
    isError: agent.status !== 0,
    exitCode: agent.status,
  };
}

/** Runs the project's ready command, showing its output and keeping the end of it for the builder. */
/**
 * The environment of the ready check between Copilot sessions. It runs tests the agent wrote, and
 * the next session could read what they saved, so it gets no secrets either.
 */
export function readyEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...withoutSecrets(from), GIT_TERMINAL_PROMPT: "0" };
}

function readyCheck(ready: string, cwd: string): { ok: boolean; output: string } {
  const result = spawnSync(ready, {
    shell: true,
    cwd,
    env: readyEnv(),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(output);
  return { ok: result.status === 0, output: output.slice(-4000) };
}

function runCopilotBuilder(
  prompt: string,
  worktree: string,
  ready: string,
  runDir: string,
  limits: AgentLimits,
): BuilderReply {
  const token = copilotToken();
  if (!token && process.env.LOTHAL_REQUIRE_TOKEN === "1") {
    return {
      result: "Copilot authentication: no token. Set the COPILOT_GITHUB_TOKEN secret.",
      isError: true,
      exitCode: null,
    };
  }
  const env = copilotEnv(token);
  const head = run("git", ["rev-parse", "HEAD"], worktree);
  const session = (task: string, minutes: number) => {
    const reply = copilotSession(
      copilotArgs(task, { model: limits.model }),
      worktree,
      minutes,
      join(runDir, "agent.log"),
      env,
    );
    // The runner makes the commit. If Copilot made one anyway, keep its changes but undo the commit.
    if (run("git", ["rev-parse", "HEAD"], worktree) !== head)
      run("git", ["reset", "--soft", head], worktree);
    return reply;
  };
  const { reply, readyOk, rounds } = fixLoop({
    prompt,
    ready,
    maxFixRounds: limits.maxFixRounds,
    deadline: Date.now() + limits.maxMinutes * 60 * 1000,
    session,
    check: () => readyCheck(ready, worktree),
    asked: () => existsSync(join(worktree, ".lothal", "question.md")),
  });
  if (rounds > 0) log(`Copilot had ${rounds} fix round(s)`);
  return { ...reply, readyOk };
}

/**
 * A review on Copilot: read-only, on the PR's checkout, with only the Copilot token. The task goes
 * in a file, because a diff can be longer than one command-line argument allows. Copilot loads
 * instruction files from the checkout it runs in, so the PR's own are removed first: the PR
 * mustn't brief its reviewer.
 */
export function runCopilotReview(
  prompt: string,
  worktree: string,
  runDir: string,
  model: string | undefined,
): ClaudeReply {
  const token = copilotToken();
  // Thrown, not returned as a reply: an unreadable review would be posted for this commit, and a
  // later run would skip the commit as reviewed even once the secret is set.
  if (!token)
    throw new Error("Copilot authentication: no token. Set the COPILOT_GITHUB_TOKEN secret.");
  for (const path of [".github/copilot-instructions.md", ".github/instructions"])
    rmSync(join(worktree, path), { recursive: true, force: true });
  mkdirSync(join(worktree, ".lothal"), { recursive: true });
  writeFileSync(join(worktree, ".lothal", "review-task.md"), prompt);
  const ask =
    "Your task is in .lothal/review-task.md. Read the whole file and do what it says. Reply with the JSON object only.";
  return copilotSession(
    copilotArgs(ask, { model, readOnly: true }),
    worktree,
    20,
    join(runDir, "agent.log"),
    copilotEnv(token),
  );
}
