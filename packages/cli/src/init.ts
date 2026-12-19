// init: sets up a repo for the factory in one command, then says what's left for a person.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { doctor } from "./doctor.ts";
import { syncLabels } from "./labels.ts";
import { log, repoName, run } from "./shared.ts";

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface InitOptions {
  repoDir: string;
  /** Overwrite files that already exist. */
  force: boolean;
  /** Also let GitHub Actions open pull requests on this repo (a repository setting). */
  allowPrs: boolean;
}

/** The project's install and ready commands, guessed from its lockfile and scripts. */
export function guessCommands(
  files: string[],
  scripts: Record<string, string>,
): { install: string; ready: string } {
  const pm = files.includes("pnpm-lock.yaml")
    ? "pnpm"
    : files.includes("yarn.lock")
      ? "yarn"
      : files.includes("bun.lock") || files.includes("bun.lockb")
        ? "bun"
        : "npm";
  const install = pm === "npm" ? "npm ci" : `${pm} install`;
  const run = (script: string) => (pm === "npm" ? `npm run ${script}` : `${pm} ${script}`);
  const ready = scripts.ready ? run("ready") : scripts.test ? run("test") : run("build");
  return { install, ready };
}

/** The commit of the lightsout checkout this command runs from: projects pin to it. */
function kitCommit(): string {
  const sha = run("git", ["rev-parse", "HEAD"], KIT);
  const dirty = run(
    "git",
    ["status", "--porcelain", "--", "packages", ".github", "skills", "hooks"],
    KIT,
  );
  if (dirty)
    log(
      "warning: this lightsout checkout has local changes; the project will pin the last commit, not them",
    );
  return sha;
}

function writeFile(
  path: string,
  content: string,
  force: boolean,
  done: string[],
  skipped: string[],
): void {
  if (existsSync(path) && !force) {
    skipped.push(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  done.push(path);
}

export function init(opts: InitOptions): boolean {
  const cwd = resolve(opts.repoDir);
  const repo = repoName(cwd);
  const sha = kitCommit();
  const template = (name: string) => readFileSync(join(KIT, "templates", name), "utf8");
  const pin = (text: string) => text.replaceAll("<commit sha>", sha);
  const written: string[] = [];
  const skipped: string[] = [];

  const pkgPath = join(cwd, "package.json");
  const scripts = existsSync(pkgPath)
    ? ((JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> })
        .scripts ?? {})
    : {};
  const files = [
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "package-lock.json",
  ].filter((f) => existsSync(join(cwd, f)));
  const commands = guessCommands(files, scripts);
  const factoryYaml = template("factory.yaml")
    .replace(/^ {2}install: .*$/m, `  install: ${commands.install}`)
    .replace(/^ {2}ready: .*$/m, `  ready: ${commands.ready}`);

  writeFile(join(cwd, "factory.yaml"), factoryYaml, opts.force, written, skipped);
  writeFile(
    join(cwd, ".github", "ISSUE_TEMPLATE", "factory-task.yml"),
    template("issue-form.yml"),
    opts.force,
    written,
    skipped,
  );
  writeFile(
    join(cwd, ".github", "workflows", "factory.yml"),
    pin(template("factory-workflow.yml")),
    opts.force,
    written,
    skipped,
  );
  writeFile(
    join(cwd, ".github", "workflows", "triage.yml"),
    pin(template("triage-workflow.yml")),
    opts.force,
    written,
    skipped,
  );
  writeFile(
    join(cwd, ".github", "workflows", "lightsout-upgrade.yml"),
    pin(template("upgrade-workflow.yml")),
    opts.force,
    written,
    skipped,
  );

  for (const path of written) log(`wrote ${path.slice(cwd.length + 1)}`);
  for (const path of skipped)
    log(`kept ${path.slice(cwd.length + 1)} (already there; --force to replace it)`);

  log(`labels: ${syncLabels(cwd).join(", ")}`);
  if (opts.allowPrs) {
    run(
      "gh",
      [
        "api",
        "-X",
        "PUT",
        `repos/${repo}/actions/permissions/workflow`,
        "-F",
        "can_approve_pull_request_reviews=true",
      ],
      cwd,
    );
    log("let GitHub Actions open pull requests on this repo");
  }

  const secret = run("gh", ["secret", "list", "--json", "name", "--jq", ".[].name"], cwd).split(
    "\n",
  );
  const steps: string[] = [];
  steps.push(
    `Check ready, install and the CI check name in factory.yaml (guessed: ${commands.install} / ${commands.ready}).`,
  );
  if (!secret.includes("CLAUDE_CODE_OAUTH_TOKEN")) {
    steps.push(
      [
        "Add your Claude token, in a terminal signed in to the account that should pay:",
        "",
        "    claude auth status",
        "    claude setup-token",
        "    pbpaste | tr -d ' \\n' | wc -c      # about 108",
        `    pbpaste | tr -d ' \\n' | gh secret set CLAUDE_CODE_OAUTH_TOKEN -R ${repo}`,
      ].join("\n"),
    );
  }
  const canOpenPrs = (() => {
    try {
      return (
        run(
          "gh",
          [
            "api",
            `repos/${repo}/actions/permissions/workflow`,
            "--jq",
            ".can_approve_pull_request_reviews",
          ],
          cwd,
        ) === "true"
      );
    } catch {
      return false;
    }
  })();
  if (!opts.allowPrs && !canOpenPrs) {
    steps.push(
      [
        "Let GitHub Actions open pull requests (or run init again with --allow-prs):",
        "",
        `    gh api -X PUT repos/${repo}/actions/permissions/workflow -F can_approve_pull_request_reviews=true`,
      ].join("\n"),
    );
  }
  steps.push(
    "Commit and push the new files, then write an issue with the form and add the factory label.",
  );
  process.stdout.write(
    `\nWhat's left:\n\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n\n")}\n\n`,
  );

  return doctor({ repoDir: cwd, skipReady: true });
}
