// upgrade: moves a project's workflows to another lightsout commit, both pins together.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { log, run } from "./shared.ts";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const USES = /(uses:\s*[\w.-]+\/lightsout\/\.github\/workflows\/[\w.-]+@)([0-9a-f]{40})/g;
const REF = /(lightsout-ref:\s*)([0-9a-f]{40})/g;

export interface Pins {
  uses: string[];
  refs: string[];
}

export function readPins(text: string): Pins {
  return {
    uses: [...text.matchAll(USES)].map((m) => m[2]!),
    refs: [...text.matchAll(REF)].map((m) => m[2]!),
  };
}

/** A problem with a workflow's pins, or undefined when they agree. */
export function pinProblem(pins: Pins): string | undefined {
  const all = new Set([...pins.uses, ...pins.refs]);
  if (pins.uses.length === 0) return undefined;
  if (pins.refs.length === 0) return "pins `uses:` but has no `lightsout-ref:`";
  if (all.size > 1) return `its pins disagree (${[...all].map((s) => s.slice(0, 7)).join(", ")})`;
  return undefined;
}

export function repin(text: string, sha: string): string {
  return text.replace(USES, `$1${sha}`).replace(REF, `$1${sha}`);
}

export const WORKFLOWS = ["factory.yml", "triage.yml"];

export function upgrade(opts: { repoDir: string; to?: string }): boolean {
  const cwd = resolve(opts.repoDir);
  run("git", ["fetch", "-q", "origin"], KIT);
  const target = run("git", ["rev-parse", opts.to ?? "origin/main"], KIT);
  if (!run("git", ["branch", "-r", "--contains", target], KIT)) {
    log(`${target.slice(0, 7)} isn't on GitHub, so a project can't pin it`);
    return false;
  }
  let from: string | undefined;
  const changes: [string, string][] = [];
  for (const name of WORKFLOWS) {
    const path = join(cwd, ".github", "workflows", name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    const pins = readPins(text);
    const problem = pinProblem(pins);
    if (problem) {
      log(`${name}: ${problem}. Fix it by hand first`);
      return false;
    }
    if (pins.uses.length === 0) continue;
    from ??= pins.uses[0];
    const next = repin(text, target);
    parse(next); // throws on broken YAML rather than writing it
    changes.push([path, next]);
  }
  if (changes.length === 0) {
    log("no lightsout workflows found in .github/workflows");
    return false;
  }
  if (from === target) {
    log(`already on ${target.slice(0, 7)}`);
    return true;
  }
  for (const [path, next] of changes) writeFileSync(path, next);
  const commits = from
    ? run("git", ["log", "--oneline", "--no-decorate", `${from}..${target}`], KIT)
    : "";
  log(`${from?.slice(0, 7) ?? "?"} -> ${target.slice(0, 7)} in ${changes.length} workflow(s)`);
  if (commits) process.stdout.write(`\nChanges since then:\n${commits}\n\n`);
  log("check the diff, run your ready check, then commit and push");
  return true;
}
