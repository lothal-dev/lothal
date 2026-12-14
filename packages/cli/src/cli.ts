#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runLocal } from "./run-local.ts";

const USAGE = `Usage: lightsout run [options]

Builds open issues labelled "factory" in the current repo, one worktree per issue,
and opens a pull request for each. Nothing is pushed with --dry-run.

Options:
  --repo-dir <path>        Repository to work on (default: current directory)
  --issue <n>              Only this issue
  --label <name>           Label that approves a build (default: factory)
  --dry-run                Build and check, but don't commit, push or open a PR
  --max-fix-rounds <n>     Times a failed ready check sends the agent back (default: 2)
  --max-budget-usd <n>     Spending cap per run when using an API key (default: 5)
  --max-minutes <n>        Time cap per run (default: 30)
  --max-changed-lines <n>  Size above which the PR is marked oversized (default: factory.yaml, else 200)
  --model <name>           Model for the builder
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "repo-dir": { type: "string" },
    issue: { type: "string" },
    label: { type: "string", default: "factory" },
    "dry-run": { type: "boolean", default: false },
    "max-fix-rounds": { type: "string", default: "2" },
    "max-budget-usd": { type: "string", default: "5" },
    "max-minutes": { type: "string", default: "30" },
    "max-changed-lines": { type: "string" },
    model: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help || positionals[0] !== "run") {
  process.stdout.write(USAGE);
  process.exit(values.help ? 0 : 1);
}

runLocal({
  repoDir: values["repo-dir"] ?? process.cwd(),
  issue: values.issue ? Number(values.issue) : undefined,
  label: values.label,
  dryRun: values["dry-run"],
  maxFixRounds: Number(values["max-fix-rounds"]),
  maxBudgetUsd: Number(values["max-budget-usd"]),
  maxMinutes: Number(values["max-minutes"]),
  maxChangedLines: values["max-changed-lines"] ? Number(values["max-changed-lines"]) : undefined,
  model: values.model,
});
