import { describe, expect, it } from "vite-plus/test";
import { parseReview, reviewComment, verdict, type Review } from "./review-format.ts";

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
