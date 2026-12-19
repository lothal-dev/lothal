import { describe, expect, it } from "vite-plus/test";
import { pinProblem, readPins, repin } from "./upgrade.ts";
import { upgradeBody } from "./upgrade-propose.ts";

const a = "a".repeat(40);
const b = "b".repeat(40);
const wf = (u: string, r: string) => `jobs:
  factory:
    uses: someone/lightsout/.github/workflows/factory.yml@${u}
    with:
      lightsout-ref: ${r}
`;

describe("pins", () => {
  it("reads both pins and accepts them when they agree", () => {
    expect(readPins(wf(a, a))).toEqual({ uses: [a], refs: [a] });
    expect(pinProblem(readPins(wf(a, a)))).toBeUndefined();
  });
  it("flags pins that disagree", () => {
    expect(pinProblem(readPins(wf(a, b)))).toMatch(/disagree/);
  });
  it("moves both pins together", () => {
    expect(readPins(repin(wf(a, a), b))).toEqual({ uses: [b], refs: [b] });
  });
});

describe("upgradeBody", () => {
  const result = {
    from: "a".repeat(40),
    target: "b".repeat(40),
    commits: "bbbbbbb Fix\nccccccc Add",
  };
  it("lists the kit's commits with a compare link", () => {
    const body = upgradeBody(result, "o/lightsout", "pr");
    expect(body).toContain(
      `https://github.com/o/lightsout/compare/${"a".repeat(40)}...${"b".repeat(40)}`,
    );
    expect(body).toContain("- bbbbbbb Fix\n- ccccccc Add");
    expect(body).toMatch(/never merges it/);
  });
  it("says how to get a PR when it can only open an issue", () => {
    expect(upgradeBody(result, "o/lightsout", "issue")).toMatch(/LIGHTSOUT_UPGRADE_TOKEN/);
  });
  it("reports a problem instead of a list", () => {
    const body = upgradeBody({ ...result, problem: "its pins disagree" }, "o/lightsout", "issue");
    expect(body).toContain("> its pins disagree");
    expect(body).not.toContain("compare");
  });
});
