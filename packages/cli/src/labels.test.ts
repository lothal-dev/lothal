import { describe, expect, it } from "vite-plus/test";
import { LABELS } from "./labels.ts";

describe("LABELS", () => {
  it("has one entry per name, with a six-digit colour", () => {
    expect(new Set(LABELS.map((l) => l.name)).size).toBe(LABELS.length);
    for (const l of LABELS) expect(l.color).toMatch(/^[0-9a-f]{6}$/);
  });
  it("covers every board column the factory moves cards to", () => {
    const columns = new Set(LABELS.map((l) => l.column));
    for (const c of ["To do", "In progress", "In review", "Blocked"])
      expect(columns.has(c as never)).toBe(true);
  });
});
