#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { claudeBuildModel, type Models } from "./config.ts";
import { doctor } from "./doctor.ts";
import { init } from "./init.ts";
import { respondPr } from "./respond.ts";
import { audit } from "./audit.ts";
import { upgrade } from "./upgrade.ts";
import { proposeUpgrade } from "./upgrade-propose.ts";
import { syncLabels } from "./labels.ts";
import { fixPr } from "./fix.ts";
import { gatePr, reviewFromComments } from "./gate.ts";
import { reviewPr } from "./review.ts";
import { scoreReview } from "./review-score.ts";
import { afterIssueClosed } from "./closed.ts";
import { runLocal, type Opened } from "./run-local.ts";
import { triageIssue } from "./triage.ts";
import {
  runUrl,
  comment,
  claudeAccount,
  claudeEnv,
  errorText,
  log,
  readFactory,
  repoName,
  reportFailure,
  run,
  type AgentLimits,
} from "./shared.ts";

const USAGE = `Usage:
  lothal run [options]      Build each open issue labelled "factory", then review, fix and gate its PR
  lothal review --pr <n>    Review a PR with a separate, read-only agent
  --if-unreviewed          review: skip when this commit already has a lothal review
  lothal score-review --set <file>  Review every PR of a known-bug set and score the reviewer
  --model a,b              score-review: models to compare on the same PRs and prompt
  lothal fix --pr <n>       Answer the latest review's findings on the PR's branch
  lothal gate --pr <n>      Merge (auto mode) or label the PR "would-merge" / "needs-person"
  lothal triage --issue <n> Check a new issue and ask the author for anything missing
                [--from-reply]  first apply replies from people who can push to the issue body
  lothal closed --issue <n> After an issue closes: close a finished split, start issues waiting on it
  lothal doctor             Check this repo is ready for the factory (no model usage)
  lothal init               Set up this repo: factory.yaml, issue form, workflows, labels; then doctor
  --force                  init: replace files that already exist
  --allow-prs              init: let GitHub Actions open pull requests on this repo
  lothal respond --pr N     Make the changes people with write access asked for on a factory PR
  lothal upgrade [--to REF]  Move this repo's workflows to the kit's latest pushed commit (or REF)
  --propose                upgrade: then open or update a pull request (or an issue) for it
  lothal audit              List merged factory PRs not yet audited, by kind of change
  --pr <n>                 audit: audit one PR; the gate's verdict and the review stay hidden until your call
  --miss <n> --reason TEXT audit: record a miss found after the merge (revert, rollback, hotfix)
  --summary                audit: audits, misses and clean audits in a row per kind
  --branch-prefix <p>      audit: which merged PRs count (default factory/)
  lothal labels             Create the factory's labels, or update their colours and descriptions
  --skip-ready             doctor: don't run install and ready

run options:
  --repo-dir <path>        Repository to work on (default: current directory)
  --issue <n>              Only this issue
  --label <name>           Label that approves a build (default: factory.yaml, else factory)
  --dry-run                Build and check, but don't commit, push or open a PR
  --max-fix-rounds <n>     Times a failed ready check sends the agent back (default: factory.yaml, else 2)
  --max-budget-usd <n>     Spending cap per run when using an API key (default: factory.yaml, else 5; review: 2)
  --max-minutes <n>        Time cap per build (default: factory.yaml, else 30)
  --job-minutes <n>        Time limit of the whole job: stop taking new issues that may not finish in it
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
    set: { type: "string" },
    post: { type: "boolean", default: false },
    "build-only": { type: "boolean", default: false },
    "skip-ready": { type: "boolean", default: false },
    "if-unreviewed": { type: "boolean", default: false },
    force: { type: "boolean", default: false },
    to: { type: "string" },
    propose: { type: "boolean", default: false },
    "from-reply": { type: "boolean", default: false },
    miss: { type: "string" },
    reason: { type: "string" },
    summary: { type: "boolean", default: false },
    "branch-prefix": { type: "string" },
    "allow-prs": { type: "boolean", default: false },
    label: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    "max-fix-rounds": { type: "string" },
    "max-budget-usd": { type: "string" },
    "max-minutes": { type: "string" },
    "max-changed-lines": { type: "string" },
    "job-minutes": { type: "string" },
    model: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

function stop(message: string): never {
  process.stderr.write(`lothal: ${message}\n\n${USAGE}`);
  process.exit(1);
}

type NumberOption =
  | "issue"
  | "pr"
  | "max-fix-rounds"
  | "max-budget-usd"
  | "max-minutes"
  | "max-changed-lines"
  | "job-minutes";

/**
 * A numeric option, or undefined when it wasn't given. Anything that isn't a plain number stops
 * the command: "--issue '#12'" must never turn into "no issue given" and build the whole backlog.
 */
function number(
  name: NumberOption,
  kind: "whole" | "amount" = "whole",
  min = 1,
): number | undefined {
  const text = values[name] ?? (name === "job-minutes" ? process.env.LOTHAL_JOB_MINUTES : "");
  if (text === undefined || text === "") return undefined;
  const ok = kind === "whole" ? /^\d+$/.test(text) : /^\d+(\.\d+)?$/.test(text);
  if (!ok || Number(text) < min || (kind === "amount" && Number(text) <= 0))
    stop(
      `--${name} must be a ${kind === "whole" ? `whole number of ${min} or more` : "number above 0"}, not "${text}"`,
    );
  return Number(text);
}

const command = positionals[0];
if (
  values.help ||
  ![
    "run",
    "review",
    "fix",
    "gate",
    "triage",
    "doctor",
    "labels",
    "init",
    "respond",
    "upgrade",
    "audit",
    "score-review",
    "closed",
  ].includes(command ?? "") ||
  (command === "score-review" && !values.set) ||
  (["review", "fix", "gate", "respond"].includes(command ?? "") && !values.pr) ||
  (["triage", "closed"].includes(command ?? "") && !values.issue)
) {
  process.stdout.write(USAGE);
  process.exit(values.help ? 0 : 1);
}
const options = {
  issue: number("issue"),
  pr: number("pr"),
  maxFixRounds: number("max-fix-rounds", "whole", 0),
  maxBudgetUsd: number("max-budget-usd", "amount"),
  maxMinutes: number("max-minutes"),
  maxChangedLines: number("max-changed-lines"),
  jobMinutes: number("job-minutes"),
};

const repoDir = values["repo-dir"] ?? process.cwd();
if (command === "audit") {
  const ok = await audit({
    repoDir,
    pr: options.pr,
    miss: values.miss ? Number(values.miss) : undefined,
    reason: values.reason,
    summary: values.summary,
    branchPrefix: values["branch-prefix"],
  });
  process.exit(ok ? 0 : 1);
}
if (command === "upgrade") {
  const result = upgrade({ repoDir, to: values.to });
  if (values.propose) proposeUpgrade(result, repoDir);
  process.exit(result.problem && !values.propose ? 1 : 0);
}
if (command === "init")
  process.exit(init({ repoDir, force: values.force, allowPrs: values["allow-prs"] }) ? 0 : 1);
if (command === "labels") {
  let approval = "factory";
  try {
    approval = readFactory(repoDir).label;
  } catch {
    // No factory.yaml yet: use the default approval label.
  }
  log(`labels: ${syncLabels(repoDir, approval).join(", ")}`);
  process.exit(0);
}
if (command === "doctor")
  process.exit(doctor({ repoDir, skipReady: values["skip-ready"] }) ? 0 : 1);
if (
  process.env.LOTHAL_REQUIRE_TOKEN === "1" &&
  !claudeEnv().CLAUDE_CODE_OAUTH_TOKEN &&
  command !== "triage" &&
  command !== "closed"
) {
  log(
    "no Claude token: set the CLAUDE_CODE_OAUTH_TOKEN secret (from `claude setup-token`). Nothing was run.",
  );
  process.exit(1);
}
log(`Claude account: ${claudeAccount()}`);
const jobStarted = Number(process.env.LOTHAL_JOB_STARTED);
// Once per job: later commands in the same job would count the earlier ones' work as setup.
const setupMark = process.env.RUNNER_TEMP ? `${process.env.RUNNER_TEMP}/lothal-setup-logged` : "";
if (jobStarted && setupMark && !existsSync(setupMark)) {
  log(`setup took ${Math.round(Date.now() / 1000 - jobStarted)}s`);
  writeFileSync(setupMark, "");
}

/** The models factory.yaml sets per step; empty when it can't be read (the step reports that). */
function configModels(): Models {
  try {
    return readFactory(repoDir).models;
  } catch {
    return {};
  }
}

const review = (pr: number, post: boolean) =>
  reviewPr({
    repoDir,
    pr,
    post,
    maxBudgetUsd: options.maxBudgetUsd ?? 2,
    model: values.model ?? configModels().review,
  });

/** After a build: review, let the builder answer the findings, review again, then the gate. */
function reviewFixGate(
  { issue, pr, draft }: Opened,
  limits: AgentLimits,
  fixRounds: number,
  fixModel: string | undefined,
): void {
  if (draft) {
    // ready failed even after the builder's fix rounds. A review can't change that outcome.
    log(`PR #${pr}: a draft because ready failed, so it goes to a person without a review`);
  } else {
    try {
      let result = review(pr, true);
      for (let round = 0; round < fixRounds && result.verdict === "flag"; round++) {
        if (!fixPr({ repoDir, pr, ...limits, model: fixModel })) break;
        result = review(pr, true);
      }
    } catch (error) {
      reportFailure(issue, `review of PR #${pr}`, error, repoDir);
    }
  }
  try {
    gatePr({ repoDir, pr });
  } catch (error) {
    reportFailure(issue, `gate on PR #${pr}`, error, repoDir);
  }
}

try {
  if (command === "triage") {
    triageIssue({
      repoDir,
      issue: options.issue!,
      formOnly: !claudeEnv().CLAUDE_CODE_OAUTH_TOKEN && process.env.LOTHAL_REQUIRE_TOKEN === "1",
      maxBudgetUsd: options.maxBudgetUsd ?? 1,
      model: values.model ?? configModels().triage,
      fromReply: values["from-reply"],
    });
  } else if (command === "review") {
    const head = run(
      "gh",
      ["pr", "view", String(options.pr), "--json", "headRefOid", "-q", ".headRefOid"],
      repoDir,
    );
    if (
      values["if-unreviewed"] &&
      reviewFromComments(repoName(repoDir), options.pr!, head, repoDir)
    ) {
      log(`PR #${options.pr}: this commit already has a review, not reviewing again`);
    } else {
      review(options.pr!, values.post);
    }
  } else if (command === "score-review") {
    const models = (values.model ?? configModels().review ?? "").split(",").filter(Boolean);
    const ok = scoreReview({
      repoDir,
      setPath: values.set!,
      models: models.length > 0 ? models : [undefined],
      maxBudgetUsd: options.maxBudgetUsd ?? 2,
    });
    if (!ok) process.exit(1);
  } else if (command === "gate") {
    gatePr({ repoDir, pr: options.pr! });
  } else if (command === "closed") {
    afterIssueClosed(repoName(repoDir), options.issue!, repoDir);
  } else {
    // Flags win over factory.yaml, which wins over the built-in defaults.
    const config = readFactory(repoDir);
    const limits: AgentLimits = {
      maxFixRounds: options.maxFixRounds ?? config.maxFixRounds ?? 2,
      maxBudgetUsd: options.maxBudgetUsd ?? config.maxBudgetUsd ?? 5,
      maxMinutes: options.maxMinutes ?? config.maxMinutes ?? 30,
      model: values.model,
    };
    if (command === "respond") {
      try {
        respondPr({ repoDir, pr: options.pr!, ...limits });
      } catch (error) {
        // The person who commented should hear about it on the PR, not only in the Actions log.
        try {
          comment(
            "pr",
            options.pr!,
            `## lothal\n\nCouldn't answer the comments on this PR: ${errorText(error).split("\n")[0]}\n\nComment again with \`@lothal\` to retry.${process.env.GITHUB_RUN_ID ? ` [Run log](${runUrl()})` : ""}`,
            repoDir,
          );
        } catch {
          // GitHub itself may be down: the run log has the error.
        }
        throw error;
      }
    } else if (command === "fix") {
      fixPr({
        repoDir,
        pr: options.pr!,
        ...limits,
        model: values.model ?? claudeBuildModel(config),
      });
    } else {
      // Each issue goes all the way through the gate before the next one starts, so a later
      // build starts from a base that already holds whatever the gate merged.
      runLocal({
        repoDir,
        issue: options.issue,
        label: values.label ?? config.label,
        dryRun: values["dry-run"],
        ...limits,
        maxChangedLines: options.maxChangedLines,
        jobMinutes: options.jobMinutes,
        afterBuild:
          values["build-only"] || values["dry-run"]
            ? undefined
            : (opened) =>
                reviewFixGate(
                  opened,
                  limits,
                  config.reviewFixRounds,
                  claudeBuildModel(config, limits.model),
                ),
      });
    }
  }
} catch (error) {
  // A step that fails outside one issue's build (factory.yaml can't be read, GitHub is unreachable).
  if (command === "run" && options.issue) reportFailure(options.issue, "run", error, repoDir);
  else log(`${command} failed: ${errorText(error)}`);
  process.exit(1);
}
