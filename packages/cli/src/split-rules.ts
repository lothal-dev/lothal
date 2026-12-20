// Splitting a big issue into sub-issues when a reply asks for it: reading the model's list, and the
// hidden line that says who asked, so a build of a sub-issue counts that person's approval.

/** Most sub-issues one split may create. */
export const MAX_PARTS = 8;

export interface Part {
  title: string;
  body: string;
  /** Indexes (0-based) of earlier parts this one needs merged first. */
  after: number[];
}

/** The parts from the model's reply, checked. Anything malformed means no split, never a partial one. */
export function parseParts(raw: unknown): Part[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_PARTS) return [];
  const parts: Part[] = [];
  for (const [i, item] of raw.entries()) {
    const p = item as { title?: unknown; body?: unknown; after?: unknown };
    if (typeof p?.title !== "string" || !p.title.trim()) return [];
    if (typeof p.body !== "string" || !p.body.trim()) return [];
    const after = (Array.isArray(p.after) ? p.after : [])
      .filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= i)
      .map((n) => n - 1);
    parts.push({ title: p.title.trim(), body: p.body.trim(), after: [...new Set(after)] });
  }
  return parts;
}

const MARKER = /<!-- lightsout:split parent=(\d+) by=([A-Za-z0-9-]+) -->/;

/**
 * The hidden line on a sub-issue: its parent and the person whose reply asked for the split. Only
 * people who can push, and the Actions bot that wrote it, can edit the body of the bot's issue.
 */
/**
 * What a part waits on: the open issues the original waited on (a part of a blocked issue is
 * blocked too, even the first), then the earlier parts it needs.
 */
export function partBlockers(inherited: number[], after: number[]): number[] {
  return [...new Set([...inherited, ...after])];
}

export function splitMarker(parent: number, by: string): string {
  return `<!-- lightsout:split parent=${parent} by=${by} -->`;
}

export function parseSplitMarker(
  body: string | null | undefined,
): { parent: number; by: string } | undefined {
  const m = MARKER.exec(body ?? "");
  return m ? { parent: Number(m[1]), by: m[2]! } : undefined;
}

/** The comment on the original issue once its parts exist. */
export function splitComment(
  parent: number,
  made: { number: number; title: string; after: number[] }[],
): string {
  return [
    `Split into ${made.length} issues, built in this order. Each is triaged on its own; this issue closes when they're all done.`,
    "",
    ...made.map(
      (m) =>
        `- #${m.number} ${m.title}${m.after.length ? ` (after ${m.after.map((n) => `#${n}`).join(", ")})` : ""}`,
    ),
    "",
    `<sub>Split from #${parent} by triage, because a reply asked for it.</sub>`,
  ].join("\n");
}
