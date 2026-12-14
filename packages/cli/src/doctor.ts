// doctor: checks that a repo is ready for the factory, without spending any model usage.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeEnv, readFactory, repoName, run } from "./shared.ts";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** A warning doesn't fail the doctor. */
  warn?: boolean;
}

function attempt(name: string, fn: () => string, warn = false): Check {
  try {
    return { name, ok: true, detail: fn() };
  } catch (error) {
    const e = error as { message?: string; stderr?: string };
    return {
      name,
      ok: false,
      warn,
      detail: ((e.stderr || e.message || String(error)) + "").trim().split("\n")[0] ?? "",
    };
  }
}

function has(cmd: string, args: string[]): boolean {
  return spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
}

export function doctor(opts: { repoDir: string; skipReady: boolean }): boolean {
  const cwd = resolve(opts.repoDir);
  const checks: Check[] = [];
  let repo = "";
  if (process.env.GITHUB_ACTIONS === "true") {
    // Actions' own token can't read the user or the viewer's permission; the workflow grants it.
    checks.push(
      attempt("GitHub token", () => {
        repo = repoName(cwd);
        return `${repo}: the workflow's token`;
      }),
    );
  } else {
    checks.push(
      attempt("GitHub CLI signed in", () => run("gh", ["api", "user", "--jq", ".login"], cwd)),
    );
    checks.push(
      attempt("Repository and push access", () => {
        repo = repoName(cwd);
        const canPush = run(
          "gh",
          ["repo", "view", "--json", "viewerPermission", "-q", ".viewerPermission"],
          cwd,
        );
        if (!["ADMIN", "MAINTAIN", "WRITE"].includes(canPush)) {
          throw new Error(`${repo}: permission is ${canPush}`);
        }
        return `${repo} (${canPush.toLowerCase()})`;
      }),
    );
  }
  checks.push(
    attempt("Can see who approves builds", () => {
      const owner = (repo || repoName(cwd)).split("/")[0];
      const permission = run(
        "gh",
        [
          "api",
          `repos/${repo || repoName(cwd)}/collaborators/${owner}/permission`,
          "-q",
          ".permission",
        ],
        cwd,
      );
      if (!permission) throw new Error("no permission returned");
      return `${owner} is ${permission}`;
    }),
  );
  const config = readFactory(cwd);
  checks.push(
    attempt("factory.yaml", () => {
      if (!existsSync(join(cwd, "factory.yaml")))
        throw new Error("missing: copy templates/factory.yaml");
      return `gate ${config.gateMode}, ${config.maxChangedLines} lines, ${config.neverAuto.length} protected paths, ${config.reviewFixRounds} fix round(s)`;
    }),
  );
  checks.push(
    attempt(
      "Issue form",
      () => {
        const dir = join(cwd, ".github", "ISSUE_TEMPLATE");
        if (!existsSync(dir))
          throw new Error("no .github/ISSUE_TEMPLATE: copy templates/issue-form.yml");
        return "present";
      },
      true,
    ),
  );
  checks.push(
    attempt("factory label", () => {
      const labels = run(
        "gh",
        ["label", "list", "--limit", "200", "--json", "name", "--jq", ".[].name"],
        cwd,
      ).split("\n");
      if (!labels.includes("factory"))
        throw new Error('no "factory" label: gh label create factory');
      return "exists";
    }),
  );
  checks.push(
    attempt("Claude Code installed", () =>
      execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(),
    ),
  );
  checks.push(
    attempt(
      "Claude token for the factory",
      () => {
        if (!claudeEnv().CLAUDE_CODE_OAUTH_TOKEN) {
          throw new Error(
            "no LIGHTSOUT_CLAUDE_TOKEN or ~/.lightsout/claude-token: runs would use this machine's login",
          );
        }
        return "set";
      },
      true,
    ),
  );
  const ciWorkflow = process.env.LIGHTSOUT_DISPATCH_CI;
  if (ciWorkflow) {
    checks.push(
      attempt("CI can be started by the factory", () => {
        const text = readFileSync(join(cwd, ".github", "workflows", ciWorkflow), "utf8");
        if (!/workflow_dispatch/.test(text))
          throw new Error(`${ciWorkflow} has no workflow_dispatch trigger`);
        return ciWorkflow;
      }),
    );
  }
  if (config.preview) {
    checks.push(
      attempt(
        "Preview screenshots",
        () => {
          if (has("agent-browser", ["--version"])) return "agent-browser";
          if (has("playwright", ["--version"])) return "playwright";
          throw new Error("neither agent-browser nor Playwright is available");
        },
        true,
      ),
    );
  }
  if (!opts.skipReady) {
    checks.push(
      attempt("ready passes on the default branch", () => {
        const install = spawnSync(config.install, { shell: true, cwd, encoding: "utf8" });
        if (install.status !== 0) throw new Error(`${config.install} failed`);
        const ready = spawnSync(config.ready, { shell: true, cwd, encoding: "utf8" });
        if (ready.status !== 0)
          throw new Error(
            `${config.ready} failed: ${(ready.stdout + ready.stderr).trim().split("\n").slice(-3).join(" ")}`,
          );
        return config.ready;
      }),
    );
  }
  for (const c of checks) {
    const mark = c.ok ? "ok  " : c.warn ? "warn" : "FAIL";
    process.stdout.write(`${mark}  ${c.name}: ${c.detail}\n`);
  }
  const failed = checks.filter((c) => !c.ok && !c.warn);
  process.stdout.write(
    failed.length === 0
      ? "lightsout: ready for the factory\n"
      : `lightsout: ${failed.length} problem(s) to fix\n`,
  );
  return failed.length === 0;
}
