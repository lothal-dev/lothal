// lightsout score-review: runs the reviewer on every PR of a known-bug set, per model, and scores it.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { reviewPr } from "./review.ts";
import {
  aggregate,
  parseKnownBugSet,
  scorePr,
  scoreTable,
  type ScoredRun,
} from "./review-score-rules.ts";
import { errorText, log, newRunDir, record, repoName, run } from "./shared.ts";

export interface ScoreOptions {
  repoDir: string;
  setPath: string;
  /** Each model reviews every PR with the same prompt; undefined is Claude Code's default. */
  models: (string | undefined)[];
  maxBudgetUsd: number;
}

export function scoreReview(opts: ScoreOptions): boolean {
  const cwd = resolve(opts.repoDir);
  const repo = repoName(cwd);
  const entries = parseKnownBugSet(readFileSync(resolve(cwd, opts.setPath), "utf8"));
  const other = entries.filter((e) => e.repo.toLowerCase() !== repo.toLowerCase());
  if (other.length > 0) {
    log(
      `the set lists PRs of another repo (${other.map((e) => `${e.repo}#${e.pr}`).join(", ")}); run it from that repo's checkout. Nothing was run.`,
    );
    return false;
  }
  const runs: ScoredRun[] = [];
  for (const entry of entries) {
    const head = run(
      "gh",
      ["pr", "view", String(entry.pr), "--json", "headRefOid", "-q", ".headRefOid"],
      cwd,
    );
    if (entry.sha && !head.startsWith(entry.sha))
      log(
        `PR #${entry.pr}: the set names ${entry.sha.slice(0, 7)}, reviewing its head ${head.slice(0, 7)}`,
      );
    for (const model of opts.models) {
      const name = model ?? "default";
      try {
        const result = reviewPr({
          repoDir: cwd,
          pr: entry.pr,
          post: false,
          preview: false,
          scoring: true,
          maxBudgetUsd: opts.maxBudgetUsd,
          model,
        });
        const score = result.readable ? scorePr(entry, result.review) : undefined;
        runs.push({ model: name, pr: entry.pr, score, costUsd: result.costUsd });
        log(
          score
            ? `PR #${entry.pr} (${name}): caught ${score.caught.length}, missed ${score.missed.length}, ${score.falseAlarms.length} false alarm(s)`
            : `PR #${entry.pr} (${name}): the reply couldn't be read, counted as unreadable`,
        );
      } catch (error) {
        log(`PR #${entry.pr} (${name}): ${errorText(error)}`);
        runs.push({ model: name, pr: entry.pr });
      }
    }
  }
  const scores = aggregate(runs);
  const table = scoreTable(scores);
  const runDir = newRunDir(repo, "score-review");
  const file = join(runDir, "score.json");
  writeFileSync(file, JSON.stringify({ repo, set: opts.setPath, scores, runs }, null, 2));
  writeFileSync(join(runDir, "score.md"), `${table}\n`);
  record({ type: "score-review", repo, set: opts.setPath, scores, runDir });
  process.stdout.write(`\n${table}\n\n`);
  log(`score saved: ${file}`);
  return true;
}
