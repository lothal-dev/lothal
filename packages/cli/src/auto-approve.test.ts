import { describe, expect, it } from "vite-plus/test";
import { autoApprover } from "./run-local.ts";

describe("autoApprover", () => {
  const issue = { labelledBy: "github-actions", author: "maya", labels: ["factory", "triaged"] };
  it("counts the author for a bot label under auto_build", () => {
    expect(autoApprover(issue, "collaborators")).toBe("maya");
  });
  it("ignores bot labels when auto_build is off or the issue wasn't found ready", () => {
    expect(autoApprover(issue, "off")).toBeUndefined();
    expect(autoApprover({ ...issue, labels: ["factory"] }, "collaborators")).toBeUndefined();
  });
  it("leaves a person's label to the normal check", () => {
    expect(autoApprover({ ...issue, labelledBy: "maya" }, "collaborators")).toBeUndefined();
  });
});
