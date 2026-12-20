// doctor: checks that a repo is ready for the factory, without spending any model usage.
import { pinProblem, readPins, WORKFLOWS } from "./upgrade.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_NEVER_AUTO, matchGlob, parseFactoryYaml, type FactoryConfig } from "./config.ts";
import { copilotToken } from "./builder.ts";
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
      repo ||= repoName(cwd);
      // Ask about a real user: whoever started this run, the signed-in user, then the repo's
      // owner (who is only a user when the repo is a personal one, not an organisation's).
      const people = new Set<string>();
      for (const login of [process.env.GITHUB_TRIGGERING_ACTOR, process.env.GITHUB_ACTOR])
        if (login) people.add(login);
      if (process.env.GITHUB_ACTIONS !== "true") {
        try {
          people.add(run("gh", ["api", "user", "--jq", ".login"], cwd));
        } catch {
          // Not signed in: the check above already says so.
        }
      }
      people.add(repo.split("/")[0]!);
      for (const login of people) {
        try {
          const permission = run(
            "gh",
            ["api", `repos/${repo}/collaborators/${login}/permission`, "-q", ".permission"],
            cwd,
          );
          if (permission) return `${login} is ${permission}`;
        } catch {
          // Not a user, or not readable: try the next one.
        }
      }
      throw new Error(`couldn't read the permission of ${[...people].join(" or ")} on ${repo}`);
    }),
  );
  checks.push(
    attempt("GitHub Actions can open pull requests", () => {
      repo ||= repoName(cwd);
      let allowed: string;
      try {
        allowed = run(
          "gh",
          [
            "api",
            `repos/${repo}/actions/permissions/workflow`,
            "--jq",
            ".can_approve_pull_request_reviews",
          ],
          cwd,
        );
      } catch {
        // The Actions token can't read repo settings: the first build shows it instead.
        return "can't read this repo's Actions settings with this token";
      }
      if (allowed !== "true")
        throw new Error(
          `off, so builds can't open their PR. Turn on "Allow GitHub Actions to create and approve pull requests" in the repo's Actions settings (in an organisation, its own Actions settings must allow it first), or run: gh api -X PUT repos/${repo}/actions/permissions/workflow -F can_approve_pull_request_reviews=true`,
        );
      return "allowed";
    }),
  );
  let read: FactoryConfig | undefined;
  checks.push(
    attempt("factory.yaml", () => {
      if (!existsSync(join(cwd, "factory.yaml")))
        throw new Error("missing: copy templates/factory.yaml");
      read = readFactory(cwd);
      return `gate ${read.gateMode}, ${read.maxChangedLines} lines, ${read.neverAuto.length} protected paths, ${read.reviewFixRounds} fix round(s)`;
    }),
  );
  // The checks below still run on the defaults when factory.yaml is missing or can't be read.
  const config = read ?? parseFactoryYaml("");
  checks.push(
    attempt("Gate knows which CI check must pass", () => {
      if (config.requiredChecks.length === 0)
        throw new Error(
          "gate.required_checks is empty, so the gate can never pass a PR: name the CI job, for example [ready]",
        );
      return config.requiredChecks.join(", ");
    }),
  );
  checks.push(
    attempt(
      "Protected paths",
      () => {
        const tracked = run("git", ["ls-files"], cwd).split("\n");
        const unused = config.neverAuto.filter(
          (glob) => !DEFAULT_NEVER_AUTO.includes(glob) && !tracked.some((f) => matchGlob(f, glob)),
        );
        const exposed = DEFAULT_NEVER_AUTO.filter(
          (glob) =>
            !tracked
              .filter((f) => matchGlob(f, glob))
              .every((f) => config.neverAuto.some((own) => matchGlob(f, own))),
        );
        const notes = [
          unused.length > 0 ? `match no file: ${unused.join(", ")}` : "",
          exposed.length > 0 ? `not covered by gate.never_auto: ${exposed.join(", ")}` : "",
        ].filter(Boolean);
        if (notes.length > 0) throw new Error(notes.join("; "));
        return `${config.neverAuto.length} patterns`;
      },
      true,
    ),
  );
  const unchecked = config.requireReviews.filter((reviewer) => reviewer !== "lothal");
  if (unchecked.length > 0) {
    checks.push({
      name: "Reviewers",
      ok: false,
      warn: true,
      detail: `the gate can't check ${unchecked.join(", ")} yet, so every PR will wait for a person. List only "lothal" under gate.require_reviews to let the gate decide`,
    });
  }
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
    attempt(
      "Workflow pins",
      () => {
        const found: string[] = [];
        for (const name of WORKFLOWS) {
          const path = join(cwd, ".github", "workflows", name);
          if (!existsSync(path)) continue;
          const pins = readPins(readFileSync(path, "utf8"));
          const problem = pinProblem(pins);
          if (problem) throw new Error(`${name}: ${problem}; run lothal upgrade`);
          if (pins.uses[0]) found.push(`${name} ${pins.uses[0].slice(0, 7)}`);
        }
        return found.join(", ") || "no lothal workflows";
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
      if (!labels.includes(config.label))
        throw new Error(`no "${config.label}" label: gh label create ${config.label}`);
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
        const token = claudeEnv().CLAUDE_CODE_OAUTH_TOKEN;
        if (!token) {
          throw new Error(
            "no LOTHAL_CLAUDE_TOKEN or ~/.lothal/claude-token: runs would use this machine's login",
          );
        }
        return tokenShape(token);
      },
      true,
    ),
  );
  if (config.agent === "copilot" || config.reviewAgent === "copilot") {
    const inActions = process.env.GITHUB_ACTIONS === "true";
    checks.push(
      attempt("Copilot CLI installed", () =>
        execFileSync("copilot", ["--version"], { encoding: "utf8" }).trim(),
      ),
    );
    checks.push(
      attempt(
        `Copilot token for the ${[config.agent === "copilot" && "builder", config.reviewAgent === "copilot" && "reviewer"].filter(Boolean).join(" and ")}`,
        () => {
          const token = copilotToken();
          if (!token)
            throw new Error("no LOTHAL_COPILOT_TOKEN: set the COPILOT_GITHUB_TOKEN secret");
          return copilotTokenShape(token);
        },
        !inActions,
      ),
    );
    if (!inActions) {
      checks.push(
        attempt(
          "COPILOT_GITHUB_TOKEN secret",
          () => {
            // Names only: GitHub never shows a secret's value.
            const names = run("gh", ["secret", "list", "--json", "name", "--jq", ".[].name"], cwd);
            if (!names.split("\n").includes("COPILOT_GITHUB_TOKEN")) throw new Error("not set");
            return "set";
          },
          true,
        ),
      );
    }
  }
  const ciWorkflow = process.env.LOTHAL_DISPATCH_CI;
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
  for (const workflow of config.afterMerge) {
    checks.push(
      attempt(`${workflow} can be started after a merge`, () => {
        const text = readFileSync(join(cwd, ".github", "workflows", workflow), "utf8");
        if (!/workflow_dispatch/.test(text))
          throw new Error(`${workflow} has no workflow_dispatch trigger`);
        return "has workflow_dispatch";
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
      ? "lothal: ready for the factory\n"
      : `lothal: ${failed.length} problem(s) to fix\n`,
  );
  return failed.length === 0;
}

/**
 * Describes a token without revealing it: its length and whether it looks like one from
 * `claude setup-token`. Throws when it clearly isn't one, so a bad paste shows before a build.
 */
export function tokenShape(token: string): string {
  const kind = token.startsWith("sk-ant-oat")
    ? "subscription token (claude setup-token)"
    : token.startsWith("sk-ant-api")
      ? "API key"
      : null;
  if (!kind) {
    throw new Error(
      `set, but it doesn't look like a Claude token (${token.length} characters, doesn't start with sk-ant-). Paste the token that claude setup-token prints.`,
    );
  }
  if (token.length < 80) {
    throw new Error(
      `${kind}, but only ${token.length} characters: it was probably cut off when copied.`,
    );
  }
  return `${kind}, ${token.length} characters`;
}

/** Describes a Copilot token without revealing it. Classic ghp_ tokens don't work with Copilot CLI. */
export function copilotTokenShape(token: string): string {
  if (token.startsWith("ghp_"))
    throw new Error(
      "a classic token (ghp_), which Copilot CLI doesn't accept: make a fine-grained one with the Copilot Requests permission",
    );
  const kind = token.startsWith("github_pat_")
    ? "fine-grained token"
    : /^gh[ou]_/.test(token)
      ? "OAuth token"
      : null;
  if (!kind)
    throw new Error(
      `set, but it doesn't look like a GitHub token (${token.length} characters, doesn't start with github_pat_)`,
    );
  return `${kind}, ${token.length} characters`;
}
