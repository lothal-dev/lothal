import { describe, expect, it } from "vite-plus/test";
import { failureKind, noChangeReason } from "./run-local.ts";

describe("failureKind", () => {
  it("sorts the agent's errors", () => {
    expect(failureKind("API Error: 401 OAuth access token is invalid")).toBe("auth");
    expect(failureKind("Claude AI usage limit reached|1765900800")).toBe("usage");
    expect(failureKind("API Error: 429 rate limit exceeded")).toBe("usage");
    expect(failureKind("API Error: 529 Overloaded")).toBe("transient");
    expect(failureKind("ready failed: 2 tests")).toBe("other");
  });
  it("keeps the reason readable", () => {
    expect(noChangeReason({ isError: true, result: "API Error: 529 Overloaded" })).toMatch(
      /temporary problem/,
    );
    expect(noChangeReason({ isError: false })).toBe("The builder made no changes.");
  });
});
