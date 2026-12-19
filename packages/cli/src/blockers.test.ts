import { describe, expect, it } from "vite-plus/test";
import { findCycle, parseBlockedBy } from "./blockers.ts";

describe("parseBlockedBy", () => {
  it("reads Blocked by lines in the usual shapes", () => {
    expect(parseBlockedBy("Blocked by #3")).toEqual([3]);
    expect(parseBlockedBy("text\n- blocked by: #4, #5\n**Blocked by** #6")).toEqual([4, 5, 6]);
  });
  it("ignores mentions that aren't a Blocked by line", () => {
    expect(parseBlockedBy("Related to #3. Not blocked by anything.")).toEqual([]);
    expect(parseBlockedBy("See #7")).toEqual([]);
  });
});

describe("findCycle", () => {
  const graph: Record<number, number[]> = { 1: [2], 2: [3], 3: [1], 4: [5], 5: [] };
  const of = (n: number) => graph[n] ?? [];
  it("finds a chain back to the start", () => {
    expect(findCycle(1, of)).toEqual([1, 2, 3, 1]);
  });
  it("returns nothing when the chain ends", () => {
    expect(findCycle(4, of)).toBeUndefined();
  });
  it("finds two issues blocking each other", () => {
    expect(findCycle(8, (n) => (n === 8 ? [9] : n === 9 ? [8] : []))).toEqual([8, 9, 8]);
  });
});
