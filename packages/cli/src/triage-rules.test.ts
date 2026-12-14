import { describe, expect, it } from "vite-plus/test";
import { formCheck, triageComment, TRIAGE_MARKER } from "./triage-rules.ts";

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
