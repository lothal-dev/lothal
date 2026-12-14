#!/usr/bin/env node
// Claude Code Stop hook: run the project's `ready` check before the agent may finish.
// Fast feedback only. The runner and CI run `ready` again, and they are the real check.
//
// Env (set by the lightsout runner; defaults suit interactive use):
//   LIGHTSOUT_READY_CMD      command to run (default "pnpm ready")
//   LIGHTSOUT_MAX_FIX_ROUNDS how many times a failure sends the agent back (default 2)
//   LIGHTSOUT_STATE_DIR      where to keep the round count (default: the OS temp dir, per session)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  // No hook input: run as a plain check.
}

const cmd = process.env.LIGHTSOUT_READY_CMD || "pnpm ready";
// Anything that isn't a whole number falls back to 2: a bad value must not mean "send back for ever".
const maxRounds = /^\d+$/.test(process.env.LIGHTSOUT_MAX_FIX_ROUNDS ?? "")
  ? Number(process.env.LIGHTSOUT_MAX_FIX_ROUNDS)
  : 2;
const stateDir =
  process.env.LIGHTSOUT_STATE_DIR || join(tmpdir(), `lightsout-${input.session_id ?? "manual"}`);
mkdirSync(stateDir, { recursive: true });
const statePath = join(stateDir, "stop-hook.json");
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { rounds: 0, results: [] };

const result = spawnSync(cmd, {
  shell: true,
  cwd: input.cwd || process.cwd(),
  encoding: "utf8",
  maxBuffer: 20 * 1024 * 1024,
  timeout: 10 * 60 * 1000,
});
const ok = result.status === 0;
state.results.push({ at: new Date().toISOString(), ok });

const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));

if (ok) {
  save();
  process.exit(0);
}

if (state.rounds >= maxRounds) {
  // Out of fix rounds: let the agent stop. The runner sees the failure and reports it.
  state.gaveUp = true;
  save();
  process.exit(0);
}

state.rounds += 1;
save();
const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-4000);
process.stderr.write(
  `\`${cmd}\` failed (fix round ${state.rounds} of ${maxRounds}). Fix the cause. Don't weaken, skip or delete tests or lint rules.\n\n${output}\n`,
);
process.exit(2);
