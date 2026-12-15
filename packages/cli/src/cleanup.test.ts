import { describe, expect, it } from "vite-plus/test";
import { findLeftovers } from "./cleanup.ts";

describe("findLeftovers", () => {
  it("closes PRs and deletes branches only for closed issues", () => {
    const got = findLeftovers({
      openPrs: [
        { number: 20, headRefName: "factory/issue-5", body: "Fixes #5" },
        { number: 21, headRefName: "factory/issue-6", body: "Fixes #6" },
        { number: 22, headRefName: "feature/x", body: "Fixes #5" },
      ],
      branches: ["factory/issue-5", "factory/issue-6", "factory/issue-7", "factory/issue-8"],
      closedIssues: new Set([5, 7]),
      building: [],
    });
    expect(got.prsToClose).toEqual([20]);
    expect(got.branchesToDelete).toEqual(["factory/issue-7"]);
  });
});
