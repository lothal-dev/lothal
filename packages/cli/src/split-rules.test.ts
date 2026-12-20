import { describe, expect, it } from "vite-plus/test";
import {
  parseParts,
  parseSplitMarker,
  partBlockers,
  splitComment,
  splitMarker,
} from "./split-rules.ts";

describe("parseParts", () => {
  const part = (title: string, after: unknown[] = []) => ({
    title,
    body: `### Done when\n\n- ${title}`,
    after,
  });
  it("reads parts in order with their earlier dependencies", () => {
    expect(parseParts([part("a"), part("b", [1]), part("c", [1, 2])]).map((p) => p.after)).toEqual([
      [],
      [0],
      [0, 1],
    ]);
  });
  it("drops dependencies on itself, later parts or nonsense", () => {
    expect(parseParts([part("a", [1, 2]), part("b", [2, 3, "1", 0])]).map((p) => p.after)).toEqual([
      [],
      [],
    ]);
  });
  it("refuses a split it can't trust whole", () => {
    expect(parseParts([part("only one")])).toEqual([]);
    expect(parseParts(Array.from({ length: 9 }, (_, i) => part(`p${i}`)))).toEqual([]);
    expect(parseParts([part("a"), { title: "no body" }])).toEqual([]);
    expect(parseParts("not a list")).toEqual([]);
  });
});

describe("split marker", () => {
  it("round-trips the parent and who asked", () => {
    expect(parseSplitMarker(`text\n\n${splitMarker(29, "maya-k")}`)).toEqual({
      parent: 29,
      by: "maya-k",
    });
    expect(parseSplitMarker("no marker")).toBeUndefined();
  });
  it("lists the parts in order", () => {
    const text = splitComment(29, [
      { number: 41, title: "Set up", after: [] },
      { number: 42, title: "Rebuild Card", after: [41] },
    ]);
    expect(text).toContain("- #41 Set up");
    expect(text).toContain("- #42 Rebuild Card (after #41)");
  });
});

describe("partBlockers", () => {
  it("makes every part wait on what the original waited on, then on earlier parts", () => {
    expect(partBlockers([30], [])).toEqual([30]);
    expect(partBlockers([30], [41])).toEqual([30, 41]);
    expect(partBlockers([], [41, 42])).toEqual([41, 42]);
    expect(partBlockers([30], [30])).toEqual([30]);
  });
});
