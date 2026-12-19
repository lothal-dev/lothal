import { describe, expect, it } from "vite-plus/test";
import {
  earlierFailures,
  failureFingerprint,
  failureMarker,
  shouldGiveUp,
} from "./failure-rules.ts";

describe("failureFingerprint", () => {
  it("is the same when only run details change", () => {
    const a = failureFingerprint(
      "build",
      "pnpm ready failed: 2 tests in /tmp/run-123/x.ts at 10:41",
    );
    const b = failureFingerprint(
      "build",
      "pnpm ready failed: 5 tests in /tmp/run-987/x.ts at 11:02",
    );
    expect(a).toBe(b);
    expect(failureFingerprint("review of PR #4", "boom")).toBe(
      failureFingerprint("review of PR #9", "boom"),
    );
  });
  it("differs when the cause or the step differs", () => {
    expect(failureFingerprint("build", "pnpm ready failed")).not.toBe(
      failureFingerprint("build", "pnpm install failed"),
    );
    expect(failureFingerprint("build", "boom")).not.toBe(
      failureFingerprint("gate on PR #1", "boom"),
    );
  });
});

describe("earlierFailures", () => {
  const fp = failureFingerprint("build", "ready failed");
  it("finds the run links of matching failures", () => {
    const bodies = [
      `## failed\n${failureMarker(fp, "https://x/runs/1")}`,
      "a person's comment",
      `## failed\n${failureMarker("aaaaaaaaaaaa", "https://x/runs/2")}`,
      `## failed\n${failureMarker(fp, "")}`,
    ];
    expect(earlierFailures(bodies, fp)).toEqual(["https://x/runs/1", ""]);
    // Error output that quotes markers counts once, as the factory's own last marker says.
    const quoted = `${failureMarker(fp, "a")}\n${failureMarker(fp, "b")}\n${failureMarker("bbbbbbbbbbbb", "c")}`;
    expect(earlierFailures([quoted], fp)).toEqual([]);
  });
  it("gives up on the third identical failure", () => {
    expect(shouldGiveUp(0)).toBe(false);
    expect(shouldGiveUp(1)).toBe(false);
    expect(shouldGiveUp(2)).toBe(true);
  });
});
