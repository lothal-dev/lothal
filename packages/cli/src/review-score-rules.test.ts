import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { parseReview, type Review } from "./review-format.ts";
import {
  aggregate,
  keywords,
  matches,
  parseKnownBugSet,
  scorePr,
  scoreTable,
  type KnownBugEntry,
} from "./review-score-rules.ts";

type Finding = Review["findings"][number];

const finding = (problem: string, over: Partial<Finding> = {}): Finding => ({
  severity: "major",
  file: "src/pagination.ts",
  line: 10,
  problem,
  confidence: "high",
  ...over,
});

const review = (...findings: Finding[]): Review => ({
  done_when: [],
  findings,
  touches_gate_files: false,
  summary: "",
});

const entry = (over: Partial<KnownBugEntry> = {}): KnownBugEntry => ({
  repo: "o/r",
  pr: 1,
  clean: false,
  defects: [
    {
      id: "last-page",
      file: "src/pagination.ts",
      description: "Last page skipped when the count divides evenly",
    },
    { id: "save-error", description: "Failed save shows success instead of the error" },
  ],
  ...over,
});

describe("parseKnownBugSet", () => {
  it("reads the example set in the repo", () => {
    const text = readFileSync(
      new URL("../../../evals/example-known-bugs.json", import.meta.url),
      "utf8",
    );
    const set = parseKnownBugSet(text);
    expect(set.map((e) => e.pr)).toEqual([101, 102, 103]);
    expect(set[2]!.clean).toBe(true);
    expect(set[1]!.defects[0]).not.toHaveProperty("file");
  });

  it("reads a bare array too", () => {
    const set = parseKnownBugSet(
      JSON.stringify([{ repo: "o/r", pr: 4, defects: [], clean: true }]),
    );
    expect(set).toEqual([{ repo: "o/r", pr: 4, defects: [], clean: true }]);
  });

  it.each([
    [{ pr: 1, defects: [], clean: true }, /owner\/name/],
    [{ repo: "o/r", pr: "#1", defects: [], clean: true }, /PR number/],
    [{ repo: "o/r", pr: 1, defects: "x" }, /must be an array/],
    [{ repo: "o/r", pr: 1, defects: [{ id: "a" }] }, /"id" and "description"/],
    [{ repo: "o/r", pr: 1, defects: [{ id: "a", description: "d" }], clean: true }, /marked clean/],
    [{ repo: "o/r", pr: 1, defects: [] }, /lists no defects/],
  ])("refuses a bad entry %j", (bad, message) => {
    expect(() => parseKnownBugSet(JSON.stringify([bad]))).toThrow(message);
  });

  it("refuses something that isn't a list", () => {
    expect(() => parseKnownBugSet("{}")).toThrow(/array/);
  });
});

describe("matches", () => {
  const defect = entry().defects[0]!;

  it("needs the same file when the defect names one, allowing a longer or shorter path", () => {
    const words = "the last page is skipped";
    expect(matches(finding(words), defect)).toBe(true);
    expect(matches(finding(words, { file: "apps/web/src/pagination.ts" }), defect)).toBe(true);
    expect(matches(finding(words, { file: "pagination.ts" }), defect)).toBe(true);
    expect(matches(finding(words, { file: "src/other.ts" }), defect)).toBe(false);
    expect(matches(finding(words, { file: "src/xpagination.ts" }), defect)).toBe(false);
    expect(matches(finding(words, { file: "" }), defect)).toBe(false);
  });

  it("needs two shared keywords, and stopwords and short words don't count", () => {
    expect(matches(finding("last item is lost"), defect)).toBe(false);
    expect(matches(finding("LAST page lost"), defect)).toBe(true);
    expect(matches(finding("when the is of"), defect)).toBe(false);
    expect([...keywords("When the page IS skipped")]).toEqual(["page", "skipped"]);
  });

  it("matches any file when the defect names none", () => {
    const save = entry().defects[1]!;
    expect(matches(finding("a failed save looks fine", { file: "x/y.ts" }), save)).toBe(true);
  });

  it("a one-keyword description needs that one keyword; an empty one never matches", () => {
    expect(matches(finding("overflow here"), { id: "a", description: "overflow" })).toBe(true);
    expect(matches(finding("overflow here"), { id: "a", description: "the it" })).toBe(false);
  });
});

describe("scorePr", () => {
  it("splits defects into caught and missed, and counts unmatched findings as false alarms", () => {
    const unrelated = finding("button colour is wrong on phones", { file: "src/button.tsx" });
    const s = scorePr(entry(), review(finding("last page skipped"), unrelated));
    expect(s).toEqual({ caught: ["last-page"], missed: ["save-error"], falseAlarms: [unrelated] });
  });

  it("ignores nits both ways", () => {
    const s = scorePr(
      entry(),
      review(
        finding("last page skipped", { severity: "nit" }),
        finding("rename this variable", { severity: "nit" }),
      ),
    );
    expect(s).toEqual({ caught: [], missed: ["last-page", "save-error"], falseAlarms: [] });
  });

  it("counts low-confidence findings like any other", () => {
    const s = scorePr(entry(), review(finding("unrelated thing broken", { confidence: "low" })));
    expect(s.falseAlarms).toHaveLength(1);
  });

  it("a second finding on a caught defect is neither a catch nor a false alarm", () => {
    const s = scorePr(
      entry(),
      review(finding("last page skipped"), finding("skipped page at the end, last one")),
    );
    expect(s).toEqual({ caught: ["last-page"], missed: ["save-error"], falseAlarms: [] });
  });

  it("one finding catches at most one defect, preferring one not yet caught", () => {
    const twin = entry({
      defects: [
        { id: "a", description: "token leaked in logs" },
        { id: "b", description: "token leaked in logs again" },
      ],
    });
    expect(scorePr(twin, review(finding("token leaked in logs"))).caught).toEqual(["a"]);
    const both = review(finding("token leaked in logs"), finding("token leaked in logs too"));
    expect(scorePr(twin, both).caught).toEqual(["a", "b"]);
  });

  it("on a clean PR every non-nit finding is a false alarm", () => {
    const s = scorePr(
      entry({ defects: [], clean: true }),
      review(finding("last page skipped"), finding("style", { severity: "nit" })),
    );
    expect(s).toEqual({ caught: [], missed: [], falseAlarms: [finding("last page skipped")] });
  });

  it("scores a recorded reviewer reply", () => {
    const reply = JSON.stringify({
      done_when: [{ line: "x", status: "met", evidence: "a:1" }],
      findings: [
        {
          severity: "minor",
          file: "app/src/pagination.ts",
          line: 42,
          problem: "When items divide evenly by the page size the last page is skipped.",
          confidence: "medium",
        },
        { severity: "major", file: "src/save.ts", line: 3, problem: "Saving shows a toast." },
      ],
      touches_gate_files: false,
      summary: "s",
    });
    const s = scorePr(entry(), parseReview(`Here it is:\n\`\`\`json\n${reply}\n\`\`\``));
    expect(s.caught).toEqual(["last-page"]);
    expect(s.missed).toEqual(["save-error"]);
    expect(s.falseAlarms.map((f) => f.file)).toEqual(["src/save.ts"]);
  });
});

describe("aggregate", () => {
  const score = (caught: number, missed: number, alarms: number) => ({
    caught: Array.from({ length: caught }, (_, i) => `c${i}`),
    missed: Array.from({ length: missed }, (_, i) => `m${i}`),
    falseAlarms: Array.from({ length: alarms }, () => finding("x")),
  });

  it("totals per model, with precision and recall, and keeps unreadable replies apart", () => {
    const scores = aggregate([
      { model: "big", pr: 1, score: score(2, 1, 1), costUsd: 1.5 },
      { model: "small", pr: 1, score: score(1, 2, 0), costUsd: 0.25 },
      { model: "big", pr: 2, score: score(1, 0, 0), costUsd: 1 },
      { model: "small", pr: 2, costUsd: 0.25 },
    ]);
    expect(scores).toEqual([
      {
        model: "big",
        prs: 2,
        unreadable: 0,
        caught: 3,
        missed: 1,
        falseAlarms: 1,
        precision: 0.75,
        recall: 0.75,
        costUsd: 2.5,
      },
      {
        model: "small",
        prs: 2,
        unreadable: 1,
        caught: 1,
        missed: 2,
        falseAlarms: 0,
        precision: 1,
        recall: 1 / 3,
        costUsd: 0.5,
      },
    ]);
  });

  it("gives null, not NaN, when there is nothing to divide by", () => {
    const [s] = aggregate([{ model: "m", pr: 1, score: score(0, 0, 0) }]);
    expect(s!.precision).toBeNull();
    expect(s!.recall).toBeNull();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });

  it("prints one table row per model", () => {
    const table = scoreTable(aggregate([{ model: "m", pr: 1, score: score(1, 1, 0) }]));
    expect(table.split("\n")).toHaveLength(3);
    expect(table).toContain("| m | 1 | 0 | 1 | 1 | 0 | 100% | 50% | $0.00 |");
    expect(scoreTable(aggregate([{ model: "m", pr: 1 }]))).toContain("| - | - |");
  });
});
