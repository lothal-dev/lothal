import { describe, expect, it } from "vite-plus/test";
import { parseDoneWhen, specText } from "./issue.ts";
import {
  formCheck,
  keepOriginal,
  peopleReplies,
  triageComment,
  TRIAGE_MARKER,
} from "./triage-rules.ts";

const good =
  "### Done when\n\n- [ ] ₹1,000 at 18% shows GST ₹180.00\n- [ ] A negative amount is rejected\n";

describe("formCheck", () => {
  it("passes an issue with checkable Done-when lines", () => {
    expect(formCheck("calc: GST calculator", good)).toEqual({ ok: true, problems: [] });
  });

  it("asks for a Done-when section", () => {
    expect(formCheck("calc: GST calculator", "Please add GST").problems[0]).toMatch(/Done when/);
  });

  it("flags vague lines", () => {
    const body = "### Done when\n\n- [ ] The page works well\n- [ ] It looks good.\n";
    expect(formCheck("ui: polish", body).problems).toHaveLength(2);
  });

  it("flags a short title", () => {
    expect(formCheck("fix", good).ok).toBe(false);
  });
});

describe("triageComment", () => {
  it("carries the marker so the same comment is updated", () => {
    expect(triageComment({ form: { ok: false, problems: ["x"] } })).toContain(TRIAGE_MARKER);
  });

  it("lists questions and a split", () => {
    const body = triageComment({
      form: { ok: true, problems: [] },
      triage: {
        ready: false,
        summary: "Needs the rate source.",
        questions: ["Which rate applies?"],
        done_when_problems: [],
        size: "split",
        split_into: ["calc: PPF logic", "ui: PPF page"],
        duplicate_of: null,
        kind: "calc-logic",
      },
    });
    expect(body).toContain("Which rate applies?");
    expect(body).toContain("calc: PPF logic");
    expect(body).toContain("Not ready yet");
  });
});

describe("peopleReplies", () => {
  const at = "2026-12-19T14:41:19Z";
  const reply = (login: string, association: string, created_at: string, type = "User") => ({
    body: "use good defaults",
    created_at,
    author_association: association,
    user: { login, type },
  });
  it("keeps replies after triage from people who can push", () => {
    const comments = [
      reply("owner", "OWNER", "2026-12-19T14:42:33Z"),
      reply("early", "OWNER", "2026-12-19T14:40:00Z"),
      reply("drive-by", "NONE", "2026-12-19T14:43:00Z"),
      reply("past-contributor", "CONTRIBUTOR", "2026-12-19T14:43:00Z"),
      reply("github-actions[bot]", "NONE", "2026-12-19T14:44:00Z", "Bot"),
      reply("member", "MEMBER", "2026-12-19T14:45:00Z"),
    ];
    expect(peopleReplies(comments, at).map((c) => c.user?.login)).toEqual(["owner", "member"]);
  });
  it("never reads a triage comment as a reply", () => {
    const own = { ...reply("owner", "OWNER", "2026-12-19T14:50:00Z"), body: `${TRIAGE_MARKER} x` };
    expect(peopleReplies([own], at)).toEqual([]);
  });
});

describe("keepOriginal", () => {
  const first = "### Done when\n\n- the old line";
  it("keeps the person's text folded below the new body, out of the spec", () => {
    const body = keepOriginal("### Done when\n\n- the new line", first);
    expect(body).toContain("<summary>Original text</summary>");
    expect(body).toContain("- the old line");
    expect(parseDoneWhen(body)).toEqual(["the new line"]);
    expect(specText(body)).not.toContain("old line");
  });
  it("keeps the very first text after a second rewrite", () => {
    const once = keepOriginal("### Done when\n\n- second", first);
    const twice = keepOriginal("### Done when\n\n- third", once);
    expect(twice).toContain("- the old line");
    expect(twice).not.toContain("- second");
    expect(parseDoneWhen(twice)).toEqual(["third"]);
  });
});
