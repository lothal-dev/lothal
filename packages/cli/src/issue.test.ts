import { describe, expect, it } from "vite-plus/test";
import {
  approvalProblem,
  branchName,
  labelledAfterLastEdit,
  linkedIssue,
  parseDoneWhen,
  prBody,
  type Approval,
} from "./issue.ts";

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
  it("stops before the lines a split adds to a part", () => {
    const part =
      "### Done when\n\n- [ ] A\n\n### Split\n\nBlocked by #41\n\n<!-- lothal:split parent=29 by=maya -->";
    expect(parseDoneWhen(part)).toEqual(["A"]);
  });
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

describe("approvalProblem", () => {
  const approved: Approval = {
    state: "OPEN",
    labels: ["factory"],
    labelledAt: "2026-12-14T10:00:00Z",
    labelledBy: "maintainer",
    lastEditedAt: "2026-12-14T09:00:00Z",
  };

  it("approves an open issue that still carries the label", () => {
    expect(approvalProblem(approved, "factory", false)).toBeUndefined();
    expect(approvalProblem(approved, "factory", true)).toBeUndefined();
  });

  it("doesn't build a closed issue or one whose label was taken off again", () => {
    expect(approvalProblem({ ...approved, state: "CLOSED" }, "factory", false)).toBe("closed");
    expect(approvalProblem({ ...approved, labels: ["needs-info"] }, "factory", false)).toContain(
      "not labelled",
    );
  });

  it("doesn't build an issue with no label event", () => {
    expect(approvalProblem({ ...approved, labelledAt: undefined }, "factory", false)).toContain(
      'no "factory" label event',
    );
  });

  it("doesn't build text or a title changed after the label went on", () => {
    const later = "2026-12-14T11:00:00Z";
    expect(approvalProblem({ ...approved, lastEditedAt: later }, "factory", false)).toContain(
      "edited",
    );
    expect(approvalProblem({ ...approved, renamedAt: later }, "factory", false)).toContain(
      "renamed",
    );
    expect(
      approvalProblem({ ...approved, renamedAt: "2026-12-14T09:30:00Z" }, "factory", false),
    ).toBeUndefined();
  });

  it("leaves a failed issue out of a backlog run until it is labelled again", () => {
    const failed = {
      ...approved,
      labels: ["factory", "factory-failed"],
      failedAt: "2026-12-14T10:30:00Z",
    };
    expect(approvalProblem(failed, "factory", true)).toContain("earlier run failed");
    // Asked for by number: a person wants it built now.
    expect(approvalProblem(failed, "factory", false)).toBeUndefined();
    // Labelled again after the failure.
    expect(
      approvalProblem({ ...failed, labelledAt: "2026-12-14T11:00:00Z" }, "factory", true),
    ).toBeUndefined();
  });
});

describe("linkedIssue", () => {
  it("reads the issue a PR fixes", () => {
    expect(linkedIssue("Fixes #7\n\nBuilt by the lothal factory.")).toBe(7);
    expect(linkedIssue("closes #12")).toBe(12);
    expect(linkedIssue("No link here")).toBe(0);
    expect(linkedIssue(null)).toBe(0);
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
