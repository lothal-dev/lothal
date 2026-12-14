import { describe, expect, it } from "vite-plus/test";
import { branchName, gateFiles, labelledAfterLastEdit, parseDoneWhen, prBody } from "./issue.ts";

const formBody = `### What's wrong or missing

There is no EMI calculator.

### Done when

- [ ] ₹10,00,000 at 9% for 20 years gives an EMI of ₹8,997
- [ ] The page shows total interest
- [x] Already done line

### Not in scope

Prepayment.
`;

describe("parseDoneWhen", () => {
  it("reads the checklist under Done when and stops at the next heading", () => {
    expect(parseDoneWhen(formBody)).toEqual([
      "₹10,00,000 at 9% for 20 years gives an EMI of ₹8,997",
      "The page shows total interest",
      "Already done line",
    ]);
  });

  it("works when Done when is the last section", () => {
    expect(parseDoneWhen("### Done when\n\n1. first\n2) second\n")).toEqual(["first", "second"]);
  });

  it("returns nothing for an empty or missing section", () => {
    expect(parseDoneWhen("### Done when\n\n_No response_\n")).toEqual([]);
    expect(parseDoneWhen("Just a sentence.")).toEqual([]);
  });
});

describe("labelledAfterLastEdit", () => {
  it("accepts an issue never edited", () => {
    expect(labelledAfterLastEdit(null, "2026-12-14T10:00:00Z")).toBe(true);
  });

  it("accepts an edit before the label", () => {
    expect(labelledAfterLastEdit("2026-12-14T09:00:00Z", "2026-12-14T10:00:00Z")).toBe(true);
  });

  it("rejects an edit after the label", () => {
    expect(labelledAfterLastEdit("2026-12-14T11:00:00Z", "2026-12-14T10:00:00Z")).toBe(false);
  });
});

describe("gateFiles", () => {
  it("finds workflow, hook, settings and package files", () => {
    expect(
      gateFiles([
        ".github/workflows/ci.yml",
        ".claude/settings.json",
        "apps/web/package.json",
        "factory.yaml",
        "packages/calc/src/emi.ts",
      ]),
    ).toEqual([
      ".github/workflows/ci.yml",
      ".claude/settings.json",
      "apps/web/package.json",
      "factory.yaml",
    ]);
  });
});

describe("prBody", () => {
  it("links the issue, lists Done when and flags gate files", () => {
    const body = prBody({
      issue: 7,
      doneWhen: ["one"],
      readyOk: false,
      changedLines: 250,
      maxChangedLines: 200,
      gateFilesTouched: ["factory.yaml"],
      costUsd: 1.234,
    });
    expect(body).toContain("Fixes #7");
    expect(body).toContain("- [ ] one");
    expect(body).toContain("**failed**");
    expect(body).toContain("over the 200 limit");
    expect(body).toContain("$1.23");
    expect(body).toContain("`factory.yaml`");
  });
});

it("names the branch after the issue", () => {
  expect(branchName(12)).toBe("factory/issue-12");
});
