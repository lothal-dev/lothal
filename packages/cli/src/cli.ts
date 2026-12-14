#!/usr/bin/env node
import { parseArgs } from "node:util";
import { fixPr } from "./fix.ts";
import { gatePr } from "./gate.ts";
import { reviewPr } from "./review.ts";
import { runLocal } from "./run-local.ts";
import { claudeAccount, claudeEnv, log, readFactory } from "./shared.ts";

const USAGE = `Usage:
  lightsout run [options]      Build each open issue labelled "factory", then review, fix and gate its PR
  lightsout review --pr <n>    Review a PR with a separate, read-only agent
  lightsout fix --pr <n>       Answer the latest review's findings on the PR's branch
  lightsout gate --pr <n>      Merge (auto mode) or label the PR "would-merge" / "needs-person"

run options:
  --repo-dir <path>        Repository to work on (default: current directory)
  --issue <n>              Only this issue
  --label <name>           Label that approves a build (default: factory)
  --dry-run                Build and check, but don't commit, push or open a PR
  --max-fix-rounds <n>     Times a failed ready check sends the agent back (default: 2)
  --max-budget-usd <n>     Spending cap per run when using an API key (default: 5; review: 2)
  --max-minutes <n>        Time cap per run (default: 30)
  --max-changed-lines <n>  Size above which the PR is marked oversized (default: factory.yaml, else 200)
  --model <name>           Model for the builder or reviewer
  --build-only             Stop after opening the PR (no review, fix or gate)

review options:
  --repo-dir <path>        Repository the PR belongs to (default: current directory)
  --pr <n>                 The pull request to review
  --post                   Post the review as a PR comment (otherwise it is only saved)
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "repo-dir": { type: "string" },
    issue: { type: "string" },
    pr: { type: "string" },
    post: { type: "boolean", default: false },
    "build-only": { type: "boolean", default: false },
    label: { type: "string", default: "factory" },
    "dry-run": { type: "boolean", default: false },
    "max-fix-rounds": { type: "string", default: "2" },
    "max-budget-usd": { type: "string" },
    "max-minutes": { type: "string", default: "30" },
    "max-changed-lines": { type: "string" },
    model: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

const command = positionals[0];
if (
  values.help ||
  !["run", "review", "fix", "gate"].includes(command ?? "") ||
  (command !== "run" && !values.pr)
) {
  process.stdout.write(USAGE);
  process.exit(values.help ? 0 : 1);
}

const repoDir = values["repo-dir"] ?? process.cwd();
if (process.env.LIGHTSOUT_REQUIRE_TOKEN === "1" && !claudeEnv().CLAUDE_CODE_OAUTH_TOKEN) {
  log(
    "no Claude token: set the CLAUDE_CODE_OAUTH_TOKEN secret (from `claude setup-token`). Nothing was run.",
  );
  process.exit(1);
}
log(`Claude account: ${claudeAccount()}`);
const limits = {
  maxFixRounds: Number(values["max-fix-rounds"]),
  maxBudgetUsd: Number(values["max-budget-usd"] ?? "5"),
  maxMinutes: Number(values["max-minutes"]),
  model: values.model,
};
const review = (pr: number) =>
  reviewPr({
    repoDir,
    pr,
    post: true,
    maxBudgetUsd: Number(values["max-budget-usd"] ?? "2"),
    model: values.model,
  });

if (command === "review") {
  reviewPr({
    repoDir,
    pr: Number(values.pr),
    post: values.post,
    maxBudgetUsd: Number(values["max-budget-usd"] ?? "2"),
    model: values.model,
  });
} else if (command === "fix") {
  fixPr({ repoDir, pr: Number(values.pr), ...limits });
} else if (command === "gate") {
  gatePr({ repoDir, pr: Number(values.pr) });
} else {
  const opened = runLocal({
    repoDir,
    issue: values.issue ? Number(values.issue) : undefined,
    label: values.label,
    dryRun: values["dry-run"],
    ...limits,
    maxChangedLines: values["max-changed-lines"] ? Number(values["max-changed-lines"]) : undefined,
  });
  if (!values["build-only"] && !values["dry-run"]) {
    const { reviewFixRounds } = readFactory(repoDir);
    for (const { pr } of opened) {
      let result = review(pr);
      for (let round = 0; round < reviewFixRounds && result.verdict === "flag"; round++) {
        if (!fixPr({ repoDir, pr, ...limits })) break;
        result = review(pr);
      }
      gatePr({ repoDir, pr });
    }
  }
}
