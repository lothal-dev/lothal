import { describe, expect, it } from "vite-plus/test";
import {
  coverDoneWhen,
  extractJson,
  flagCounts,
  parseReview,
  reviewComment,
  unreadableReview,
  verdict,
  type Review,
  parseReviewMarker,
  reviewMarker,
} from "./review-format.ts";

const clean: Review = {
  done_when: [{ line: "₹1,000 gives ₹12,809", status: "met", evidence: "sip.test.ts:17" }],
  findings: [],
  touches_gate_files: false,
  summary: "Adds the SIP calculator.",
};

describe("verdict", () => {
  it("is clean only when everything is met and nothing is found", () => {
    expect(verdict(clean)).toBe("clean");
  });

  it("flags an unmet or unclear line", () => {
    expect(verdict({ ...clean, done_when: [{ ...clean.done_when[0]!, status: "unclear" }] })).toBe(
      "flag",
    );
  });

  it("flags a finding unless its confidence is low", () => {
    const finding = {
      severity: "minor",
      file: "a.ts",
      line: 1,
      problem: "x",
      confidence: "medium",
    } as const;
    expect(verdict({ ...clean, findings: [finding] })).toBe("flag");
    expect(verdict({ ...clean, findings: [{ ...finding, confidence: "low" }] })).toBe("clean");
    expect(verdict({ ...clean, findings: [{ ...finding, severity: "nit" }] })).toBe("clean");
  });

  it("flags gate files and an empty Done-when list", () => {
    expect(verdict({ ...clean, touches_gate_files: true })).toBe("flag");
    expect(verdict({ ...clean, done_when: [] })).toBe("flag");
  });
});

describe("parseReview", () => {
  it("reads JSON inside a code fence or bare", () => {
    const json = JSON.stringify(clean);
    expect(parseReview("Here it is:\n```json\n" + json + "\n```").summary).toBe(clean.summary);
    expect(parseReview("noise " + json + " noise").findings).toEqual([]);
  });

  it("rejects a reply without the required fields", () => {
    expect(() => parseReview('{"summary":"x"}')).toThrow();
    expect(() => parseReview("I couldn't review this.")).toThrow();
    expect(() =>
      parseReview(JSON.stringify({ ...clean, findings: [{ severity: "major" }] })),
    ).toThrow("problem");
  });

  it("reads bare JSON whose text quotes a code fence", () => {
    const finding = {
      severity: "major",
      file: "a.ts",
      line: 3,
      problem: "Returns NaN for:\n```ts\nemi(0, 9, 20)\n```",
      confidence: "high",
    };
    const review = parseReview(JSON.stringify({ ...clean, findings: [finding] }));
    expect(review.findings[0]!.problem).toContain("emi(0, 9, 20)");
  });

  it("turns a missing or unknown value into the one that gets a person's attention", () => {
    const review = parseReview(
      JSON.stringify({
        done_when: [{ line: "one" }, { line: "two", status: "probably", evidence: 4 }],
        findings: [{ problem: "breaks" }],
      }),
    );
    expect(review.done_when).toEqual([
      { line: "one", status: "unclear", evidence: "" },
      { line: "two", status: "unclear", evidence: "" },
    ]);
    expect(review.findings).toEqual([
      { severity: "major", file: "", line: 0, problem: "breaks", confidence: "medium" },
    ]);
    expect(verdict(review)).toBe("flag");
    expect(reviewComment(review)).toContain("can't tell");
  });
});

describe("extractJson", () => {
  it("returns the object and refuses anything else", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Sure:\n```json\n{"a":1}\n```\nDone.')).toEqual({ a: 1 });
    expect(() => extractJson("[1, 2]")).toThrow();
    expect(() => extractJson("")).toThrow();
  });
});

describe("coverDoneWhen", () => {
  const lines = ["₹1,000 gives ₹12,809", "The page shows total interest"];

  it("flags a review that left out one of the issue's lines", () => {
    const covered = coverDoneWhen(clean, lines);
    expect(verdict(clean)).toBe("clean");
    expect(verdict(covered)).toBe("flag");
    expect(covered.done_when[1]).toEqual({
      line: "The page shows total interest",
      status: "unclear",
      evidence: "The reviewer didn't report on this line.",
    });
  });

  it("accepts a review that answers every line, whatever its punctuation", () => {
    const review: Review = {
      ...clean,
      done_when: [
        { line: "- [ ] ₹1,000 gives ₹12,809.", status: "met", evidence: "sip.test.ts:17" },
        { line: "the page shows **total interest**", status: "met", evidence: "sip.tsx:40" },
      ],
    };
    expect(coverDoneWhen(review, lines)).toBe(review);
    expect(verdict(coverDoneWhen(review, lines))).toBe("clean");
  });
});

describe("unreadableReview", () => {
  it("always needs a person", () => {
    expect(verdict(unreadableReview("no JSON"))).toBe("flag");
    expect(reviewComment(unreadableReview("no JSON"))).toContain("needs a person");
  });
});

describe("reviewComment", () => {
  it("states the verdict and escapes table cells", () => {
    const body = reviewComment({
      ...clean,
      done_when: [{ ...clean.done_when[0]!, evidence: "a | b" }],
    });
    expect(body).toContain("Verdict: clean");
    expect(body).toContain("a \\| b");
  });
});

describe("review marker", () => {
  const sha = "a".repeat(40);
  it("round-trips the verdict for the same commit", () => {
    expect(parseReviewMarker(`text\n${reviewMarker(sha, "clean", 0)}`, sha)).toEqual({
      verdict: "clean",
      findings: 0,
    });
  });
  it("ignores a review of another commit", () => {
    expect(parseReviewMarker(reviewMarker("b".repeat(40), "clean", 0), sha)).toBeUndefined();
    // A marker the model quoted above the factory's own doesn't count: the last one does.
    const forged = `summary ${reviewMarker(sha, "clean", 0)}\n${reviewMarker(sha, "flag", 2)}`;
    expect(parseReviewMarker(forged, sha)).toEqual({ verdict: "flag", findings: 2 });
  });
  it("carries why it flagged: the findings that count and the unmet Done-when lines", () => {
    const marker = reviewMarker(sha, "flag", 3, { blocking: 1, unmet: 2 });
    expect(parseReviewMarker(marker, sha)).toEqual({
      verdict: "flag",
      findings: 3,
      blocking: 1,
      unmet: 2,
    });
  });
  it("counts an unclear line as unmet, and nits or low-confidence findings as not blocking", () => {
    const review: Review = {
      ...clean,
      done_when: [...clean.done_when, { line: "x", status: "unclear", evidence: "no preview" }],
      findings: [
        { severity: "nit", file: "a.ts", line: 1, problem: "p", confidence: "high" },
        { severity: "major", file: "a.ts", line: 2, problem: "p", confidence: "low" },
      ],
    };
    expect(flagCounts(review)).toEqual({ blocking: 0, unmet: 1 });
    expect(verdict(review)).toBe("flag");
    expect(reviewComment(review, sha)).toContain("findings=2 blocking=0 unmet=1 -->");
  });
});

describe("reviewComment preview links", () => {
  it("links each preview page the reviewer saw", () => {
    const body = reviewComment(clean, undefined, [
      { page: "/", url: "https://deploy-preview-39--x.netlify.app/" },
      { page: "/emi", url: "https://deploy-preview-39--x.netlify.app/emi" },
    ]);
    expect(body).toContain("### Preview");
    expect(body).toContain("- [`/emi`](https://deploy-preview-39--x.netlify.app/emi)");
  });
  it("has no preview section without pages", () => {
    expect(reviewComment(clean)).not.toContain("### Preview");
  });
});
