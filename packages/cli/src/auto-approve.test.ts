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

describe("autoApprover for a part of a split", () => {
  const part = {
    labelledBy: "github-actions",
    author: "github-actions",
    labels: ["factory", "triaged"],
    body: "### Done when\n\n- x\n\n<!-- lightsout:split parent=29 by=maya -->",
  };
  it("counts the person who asked for the split", () => {
    expect(autoApprover(part, "collaborators")).toBe("maya");
  });
  it("counts nobody for a bot issue without the split line", () => {
    expect(
      autoApprover({ ...part, body: "### Done when\n\n- x" }, "collaborators"),
    ).toBeUndefined();
  });
});
