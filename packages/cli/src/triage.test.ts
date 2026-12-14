import { describe, expect, it } from "vite-plus/test";
import { parseTriage } from "./triage.ts";

describe("parseTriage", () => {
  it("reads a full reply", () => {
    const reply = {
      ready: true,
      summary: "Clear.",
      questions: [],
      done_when_problems: [],
      size: "small",
      split_into: [],
      duplicate_of: null,
      kind: "web-ui",
    };
    expect(parseTriage("```json\n" + JSON.stringify(reply) + "\n```")).toEqual(reply);
  });

  it("treats anything missing as not ready", () => {
    const triage = parseTriage('{"summary": "Needs a number.", "questions": ["Which rate?", 4]}');
    expect(triage.ready).toBe(false);
    expect(triage.questions).toEqual(["Which rate?"]);
    expect(triage.done_when_problems).toEqual([]);
    expect(triage.split_into).toEqual([]);
    expect(parseTriage('{"ready": "yes"}').ready).toBe(false);
  });

  it("refuses a reply with no JSON", () => {
    expect(() => parseTriage("Looks fine to me.")).toThrow();
  });
});
