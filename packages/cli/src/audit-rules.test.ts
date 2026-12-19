import { describe, expect, it } from "vite-plus/test";
import {
  auditComment,
  kindsOf,
  parseAuditMarker,
  summarize,
  type AuditEntry,
} from "./audit-rules.ts";

const kinds = { "web-ui": ["apps/web/**"], "shared-logic": ["packages/**"] };

describe("kindsOf", () => {
  it("names every kind a PR touches, and other for the rest", () => {
    expect(kindsOf(["apps/web/a.tsx", "packages/x/b.ts"], kinds)).toEqual([
      "shared-logic",
      "web-ui",
    ]);
    expect(kindsOf(["README.md"], kinds)).toEqual(["other"]);
  });
});

const entry = (
  pr: number,
  call: AuditEntry["call"],
  mergedAt: string,
  k = ["web-ui"],
): AuditEntry => ({
  pr,
  kinds: k,
  call,
  reason: "r",
  auditor: "me",
  at: "2026-12-19T00:00:00Z",
  mergedAt,
});

describe("audit record", () => {
  it("round-trips through the comment", () => {
    const e = entry(4, "clean", "2026-12-01T00:00:00Z");
    expect(parseAuditMarker(auditComment(e))).toEqual(e);
    expect(parseAuditMarker("<!-- lightsout-audit: {nope} -->")).toBeUndefined();
    expect(
      parseAuditMarker(`<!-- lightsout-audit: ${JSON.stringify({ ...e, call: "fine" })} -->`),
    ).toBeUndefined();
  });

  it("counts clean audits in a row in merge order, not audit order", () => {
    const r = summarize([
      entry(3, "clean", "2026-12-03T00:00:00Z"),
      entry(1, "defect", "2026-12-01T00:00:00Z"),
      entry(2, "clean", "2026-12-02T00:00:00Z"),
    ]);
    expect(r).toEqual([{ kind: "web-ui", audits: 3, misses: 1, cleanInRow: 2 }]);
  });

  it("a miss found later breaks the run without counting as an audit", () => {
    const r = summarize([
      entry(1, "clean", "2026-12-01T00:00:00Z"),
      entry(2, "clean", "2026-12-02T00:00:00Z"),
      entry(2, "miss", "2026-12-02T00:00:00Z"),
    ]);
    expect(r).toEqual([{ kind: "web-ui", audits: 2, misses: 1, cleanInRow: 0 }]);
  });

  it("keeps a record for each kind a PR touched", () => {
    const r = summarize([entry(1, "clean", "2026-12-01T00:00:00Z", ["web-ui", "config"])]);
    expect(r.map((k) => k.kind)).toEqual(["config", "web-ui"]);
  });
});
