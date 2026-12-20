import { describe, expect, it } from "vite-plus/test";
import { waitingOn } from "./closed.ts";

describe("waitingOn", () => {
  const issue = (number: number, body: string, linked: number[] = []) => ({ number, body, linked });
  it("finds approved issues that named the closed one, in the body or as a GitHub link", () => {
    const open = [
      issue(45, "### Notes\n\nBlocked by #30"),
      issue(46, "Blocked by #30, #45"),
      issue(47, "No blockers"),
      issue(48, "", [30]),
    ];
    expect(waitingOn([30], open)).toEqual([45, 46, 48]);
    expect(waitingOn([45], open)).toEqual([46]);
    expect(waitingOn([99], open)).toEqual([]);
  });
  it("counts the closed split original too", () => {
    expect(waitingOn([46, 32], [issue(50, "Blocked by #32")])).toEqual([50]);
  });
  it("ignores a mention that isn't a Blocked by line", () => {
    expect(waitingOn([30], [issue(51, "Builds on the layout from #30.")])).toEqual([]);
  });
});
