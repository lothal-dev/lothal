import { describe, expect, it } from "vite-plus/test";
import {
  parseParts,
  parseSplitMarker,
  partBlockers,
  splitComment,
  splitAskedBy,
  splitDone,
  splitMarker,
  splitParentOf,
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
    // Enterprise Managed Users' logins end in _shortcode.
    expect(parseSplitMarker(splitMarker(29, "mona-cat_octo"))?.by).toBe("mona-cat_octo");
  });
  it("lists the parts in order", () => {
    const text = splitComment(29, [
      { number: 41, title: "Set up", after: [] },
      { number: 42, title: "Rebuild Card", after: [41] },
    ]);
    expect(text).toContain("- #41 Set up");
    expect(text).toContain("- #42 Rebuild Card (after #41)");
  });
  it("says why it split", () => {
    expect(splitComment(29, [])).toContain("because a reply asked for it");
    expect(splitComment(29, [], true)).toContain("too big for one change (auto_split)");
  });
});

describe("closing the original of a split", () => {
  const part = { author: "github-actions[bot]", body: `Do x.\n\n${splitMarker(29, "maya")}` };

  it("trusts the marker only on an issue the Actions bot wrote, and reads the last one", () => {
    expect(splitParentOf(part)).toBe(29);
    // Anyone can open an issue with a marker in it, then close it.
    expect(splitParentOf({ ...part, author: "stranger" })).toBeUndefined();
    // A marker the model copied into the part's text sits above the factory's own.
    const copied = `${splitMarker(5, "eve")}\n${part.body}`;
    expect(parseSplitMarker(copied)).toEqual({ parent: 29, by: "maya" });
  });

  it("closes only when the closed issue is a sub-issue and none is left open", () => {
    const closed = [
      { number: 45, state: "closed" },
      { number: 46, state: "closed" },
    ];
    expect(splitDone(46, closed)).toBe(true);
    expect(splitDone(46, [closed[0]!, { number: 46, state: "open" }])).toBe(false);
    // GitHub never linked the part, or it isn't one: nothing to count, so nothing closes.
    expect(splitDone(46, [])).toBe(false);
    expect(splitDone(99, closed)).toBe(false);
    // A person dropped a part: they decide about the original.
    expect(
      splitDone(46, [closed[0]!, { number: 46, state: "closed", reason: "not_planned" }]),
    ).toBe(false);
  });
});

describe("splitAskedBy", () => {
  const writers = new Set(["alice", "carol"]);
  const canPush = (login: string) => writers.has(login);
  it("credits who asked, not who replied last", () => {
    const replies = [
      { login: "alice", body: "Split it" },
      { login: "bob", body: "+1" },
    ];
    expect(splitAskedBy(replies, canPush)).toBe("alice");
  });
  it("takes the newest split request from someone who can push", () => {
    const replies = [
      { login: "alice", body: "split it" },
      { login: "bob", body: "please split this" },
      { login: "carol", body: "Yes, split it into three" },
    ];
    expect(splitAskedBy(replies, canPush)).toBe("carol");
  });
  it("falls back to the newest writer, and to nobody", () => {
    expect(splitAskedBy([{ login: "alice", body: "break it up" }], canPush)).toBe("alice");
    expect(splitAskedBy([{ login: "bob", body: "split it" }], canPush)).toBeUndefined();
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
