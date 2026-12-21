// Splitting a big issue into sub-issues, when a reply asks for it or under auto_split: reading the
// model's list, and the hidden line that says who asked (under auto_split, the original's author),
// so a build of a sub-issue counts that person's approval.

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

// A login: letters, digits and hyphens, plus an underscore for Enterprise Managed Users.
const MARKER = /<!-- lothal:split parent=(\d+) by=([\w-]+) -->/g;

/**
 * What a part waits on: the open issues the original waited on (a part of a blocked issue is
 * blocked too, even the first), then the earlier parts it needs.
 */
export function partBlockers(inherited: number[], after: number[]): number[] {
  return [...new Set([...inherited, ...after])];
}

/**
 * The hidden line on a sub-issue: its parent and the person who asked for the split. Only people
 * who can push, and the Actions bot that wrote it, can edit the body of the bot's issue.
 */
export function splitMarker(parent: number, by: string): string {
  return `<!-- lothal:split parent=${parent} by=${by} -->`;
}

export function parseSplitMarker(
  body: string | null | undefined,
): { parent: number; by: string } | undefined {
  // The factory appends its marker last. A part's text above it comes from the model.
  const m = [...(body ?? "").matchAll(MARKER)].at(-1);
  return m ? { parent: Number(m[1]), by: m[2]! } : undefined;
}

/** The Actions bot, which writes the parts of a split and adds labels under auto_build. */
export function isActionsBot(login: string | undefined): boolean {
  return (
    login === "github-actions" || login === "github-actions[bot]" || login === "app/github-actions"
  );
}

/**
 * The original a closed issue was split from. Only a part the Actions bot wrote counts: anyone can
 * open an issue with a marker in it and close it.
 */
export function splitParentOf(issue: { author: string; body: string }): number | undefined {
  return isActionsBot(issue.author) ? parseSplitMarker(issue.body)?.parent : undefined;
}

/**
 * True when the original can close: `part` is one of its sub-issues, none of them is open, and none
 * was closed as not planned. A person who drops a part decides what happens to the original.
 */
export function splitDone(
  part: number,
  subIssues: { number: number; state: string; reason?: string }[],
): boolean {
  return (
    subIssues.some((s) => s.number === part) &&
    subIssues.every((s) => s.state !== "open" && s.reason !== "not_planned")
  );
}

/**
 * Who asked for a split, among the replies that led to it (oldest first): the newest one that says
 * "split" from someone who can push, else the newest reply from someone who can push. Not simply
 * the last reply: a "+1" after "split it" mustn't make its author the parts' approver.
 */
export function splitAskedBy(
  replies: { login: string; body: string }[],
  canPush: (login: string) => boolean,
): string | undefined {
  const newest = [...replies].reverse().filter((r) => canPush(r.login));
  return (newest.find((r) => /\bsplit/i.test(r.body)) ?? newest[0])?.login;
}

/** The comment on the original issue once its parts exist. */
export function splitComment(
  parent: number,
  made: { number: number; title: string; after: number[] }[],
  auto = false,
): string {
  return [
    `Split into ${made.length} issues, built in this order. Each is triaged on its own; this issue closes when they're all done.`,
    "",
    ...made.map(
      (m) =>
        `- #${m.number} ${m.title}${m.after.length ? ` (after ${m.after.map((n) => `#${n}`).join(", ")})` : ""}`,
    ),
    "",
    auto
      ? `<sub>Split from #${parent} by triage, because it was too big for one change (auto_split).</sub>`
      : `<sub>Split from #${parent} by triage, because a reply asked for it.</sub>`,
  ].join("\n");
}
