import { describe, expect, it } from "vite-plus/test";
import { pinProblem, readPins, repin } from "./upgrade.ts";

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
