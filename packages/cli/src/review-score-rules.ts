// Pure rules for scoring the reviewer on a known-bug set: reading the set, matching findings to
// known defects, and the totals per model.
import type { Review } from "./review-format.ts";

export interface Defect {
  id: string;
  file?: string;
  description: string;
}

export interface KnownBugEntry {
  repo: string;
  pr: number;
  sha?: string;
  defects: Defect[];
  clean: boolean;
}

/** Reads a known-bug set (a JSON array, or `{ "entries": [...] }`) and checks every entry. */
export function parseKnownBugSet(text: string): KnownBugEntry[] {
  const raw: unknown = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown })?.entries;
  if (!Array.isArray(list)) throw new Error("The set must be a JSON array of entries.");
  return list.map((value, i) => {
    const e = value as Record<string, unknown>;
    const where = `Entry ${i + 1}`;
    if (typeof e?.repo !== "string" || !e.repo.includes("/"))
      throw new Error(`${where}: "repo" must be owner/name.`);
    if (!Number.isInteger(e.pr) || (e.pr as number) < 1)
      throw new Error(`${where}: "pr" must be a PR number.`);
    if (!Array.isArray(e.defects)) throw new Error(`${where}: "defects" must be an array.`);
    const defects = e.defects.map((d: Record<string, unknown>, j) => {
      if (typeof d?.id !== "string" || typeof d.description !== "string")
        throw new Error(`${where}, defect ${j + 1}: needs "id" and "description".`);
      return {
        id: d.id,
        description: d.description,
        ...(typeof d.file === "string" && d.file ? { file: d.file } : {}),
      };
    });
    const clean = e.clean === true;
    if (clean && defects.length > 0) throw new Error(`${where}: marked clean but lists defects.`);
    if (!clean && defects.length === 0)
      throw new Error(`${where}: lists no defects; mark it "clean": true if it has none.`);
    return {
      repo: e.repo,
      pr: e.pr as number,
      ...(typeof e.sha === "string" ? { sha: e.sha } : {}),
      defects,
      clean,
    };
  });
}

const STOPWORDS = new Set(
  "the and for with that this from when what into are was were has have not but its it's than then can cannot does doesn't don't will would should could which there their they them user users code".split(
    " ",
  ),
);

/** The words of a sentence that can tell two descriptions apart. */
export function keywords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w)),
  );
}

/** Same file when one path ends with the other (a set may name `src/a.ts` for `apps/web/src/a.ts`). */
function sameFile(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/^\.?\//, "");
  const [x, y] = [norm(a), norm(b)];
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** Shared keywords a finding needs to count as describing a defect. */
export const MIN_SHARED = 2;

type Finding = Review["findings"][number];

export function matches(finding: Finding, defect: Defect): boolean {
  if (defect.file && !(finding.file && sameFile(finding.file, defect.file))) return false;
  const want = keywords(defect.description);
  const got = keywords(finding.problem);
  let shared = 0;
  for (const w of want) if (got.has(w)) shared++;
  return want.size > 0 && shared >= Math.min(MIN_SHARED, want.size);
}

export interface PrScore {
  caught: string[];
  missed: string[];
  falseAlarms: Finding[];
}

/**
 * Matches a review's findings to a PR's known defects. Nits never count either way. A finding
 * matches at most one defect; a second finding on a defect already caught is not a false alarm.
 */
export function scorePr(entry: KnownBugEntry, review: Review): PrScore {
  const caught = new Set<string>();
  const falseAlarms: Finding[] = [];
  for (const finding of review.findings.filter((f) => f.severity !== "nit")) {
    const hits = entry.defects.filter((d) => matches(finding, d));
    if (hits.length === 0) falseAlarms.push(finding);
    else caught.add((hits.find((d) => !caught.has(d.id)) ?? hits[0]!).id);
  }
  const ids = entry.defects.map((d) => d.id);
  return {
    caught: ids.filter((id) => caught.has(id)),
    missed: ids.filter((id) => !caught.has(id)),
    falseAlarms,
  };
}

export interface ModelScore {
  model: string;
  prs: number;
  unreadable: number;
  caught: number;
  missed: number;
  falseAlarms: number;
  precision: number | null;
  recall: number | null;
  costUsd: number;
}

export interface ScoredRun {
  model: string;
  pr: number;
  /** Undefined when the reviewer's reply couldn't be read: not scored, counted apart. */
  score?: PrScore;
  costUsd?: number;
}

const ratio = (a: number, b: number) => (b === 0 ? null : a / b);

/** Totals per model, in the order the models first appear. */
export function aggregate(runs: ScoredRun[]): ModelScore[] {
  const byModel = new Map<string, ModelScore>();
  for (const r of runs) {
    const m = byModel.get(r.model) ?? {
      model: r.model,
      prs: 0,
      unreadable: 0,
      caught: 0,
      missed: 0,
      falseAlarms: 0,
      precision: null,
      recall: null,
      costUsd: 0,
    };
    m.prs++;
    m.costUsd += r.costUsd ?? 0;
    if (!r.score) m.unreadable++;
    else {
      m.caught += r.score.caught.length;
      m.missed += r.score.missed.length;
      m.falseAlarms += r.score.falseAlarms.length;
    }
    m.precision = ratio(m.caught, m.caught + m.falseAlarms);
    m.recall = ratio(m.caught, m.caught + m.missed);
    byModel.set(r.model, m);
  }
  return [...byModel.values()];
}

const pct = (n: number | null) => (n === null ? "-" : `${Math.round(n * 100)}%`);

export function scoreTable(scores: ModelScore[]): string {
  return [
    "| Model | PRs | Unreadable | Caught | Missed | False alarms | Precision | Recall | Cost |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...scores.map(
      (s) =>
        `| ${s.model} | ${s.prs} | ${s.unreadable} | ${s.caught} | ${s.missed} | ${s.falseAlarms} | ${pct(s.precision)} | ${pct(s.recall)} | $${s.costUsd.toFixed(2)} |`,
    ),
  ].join("\n");
}
