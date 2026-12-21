// Blocked-by between issues: an issue waits until every issue blocking it is closed.
import { specText } from "./issue.ts";
import { comment, log, run, trustedComments } from "./shared.ts";

const CYCLE_MARKER = "<!-- lothal-blocked-cycle -->";

/**
 * Issue numbers named on "Blocked by #N" lines (several per line allowed: "Blocked by #3, #4"), in
 * the spec only: a line in the original text triage kept may be one a reply took out.
 */
export function parseBlockedBy(body: string): number[] {
  const found = new Set<number>();
  for (const line of specText(body).split("\n")) {
    const m = /^\s*(?:[-*]\s*)?(?:\*\*)?blocked by(?:\*\*)?:?\s*(.+)$/i.exec(line);
    if (!m) continue;
    for (const ref of m[1]!.matchAll(/#(\d+)/g)) found.add(Number(ref[1]));
  }
  return [...found];
}

/**
 * A chain of open issues that leads back to `start`, or undefined. `blockersOf` gives the open
 * issues blocking one issue.
 */
export function findCycle(
  start: number,
  blockersOf: (n: number) => number[],
  limit = 25,
): number[] | undefined {
  const seen = new Set<number>();
  const walk = (n: number, path: number[]): number[] | undefined => {
    for (const next of blockersOf(n)) {
      if (next === start) return [...path, start];
      if (seen.has(next) || path.length >= limit) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return undefined;
  };
  return walk(start, [start]);
}

/** Open issues blocking issue n: GitHub's blocked-by links plus "Blocked by #N" lines in its body. */
export function openBlockers(repo: string, n: number, body: string, cwd: string): number[] {
  const all = new Set(parseBlockedBy(body));
  try {
    const linked = run(
      "gh",
      [
        "api",
        `repos/${repo}/issues/${n}/dependencies/blocked_by`,
        "--jq",
        '.[] | select(.state == "open") | .number',
      ],
      cwd,
    );
    for (const line of linked.split("\n").filter(Boolean)) all.add(Number(line));
  } catch {
    // No dependencies API on this host or plan: the body's lines still count.
  }
  return [...all].filter((b) => b !== n && issueOpen(b, cwd));
}

const openCache = new Map<number, boolean>();
function issueOpen(n: number, cwd: string): boolean {
  if (!openCache.has(n)) {
    try {
      openCache.set(
        n,
        run("gh", ["issue", "view", String(n), "--json", "state", "--jq", ".state"], cwd) ===
          "OPEN",
      );
    } catch {
      // A missing issue (or a PR number) blocks nothing.
      openCache.set(n, false);
    }
  }
  return openCache.get(n)!;
}

/**
 * Why issue n must wait, or undefined when nothing open blocks it. A cycle is reported once on the
 * issue, so hourly sweeps stay quiet.
 */
export function blockedReason(
  repo: string,
  n: number,
  body: string,
  cwd: string,
): string | undefined {
  const blockers = openBlockers(repo, n, body, cwd);
  if (blockers.length === 0) return undefined;
  const bodies = new Map<number, string>([[n, body]]);
  const bodyOf = (i: number) => {
    if (!bodies.has(i)) {
      let text = "";
      try {
        text = run("gh", ["issue", "view", String(i), "--json", "body", "--jq", ".body"], cwd);
      } catch {
        // Unreadable: count only its GitHub links.
      }
      bodies.set(i, text);
    }
    return bodies.get(i)!;
  };
  const cycle = findCycle(n, (i) => (i === n ? blockers : openBlockers(repo, i, bodyOf(i), cwd)));
  if (cycle) {
    const chain = cycle.map((i) => `#${i}`).join(" → ");
    try {
      if (!trustedComments(repo, n, cwd).some((c) => c.body.includes(CYCLE_MARKER)))
        comment(
          "issue",
          n,
          `## lothal: blocked in a circle\n\n${chain} each wait for the next, so none of them can be built. Remove one of the blocked-by links.\n${CYCLE_MARKER}`,
          cwd,
        );
    } catch (error) {
      log(`#${n}: couldn't report the cycle: ${String(error)}`);
    }
    return `blocked in a circle: ${chain}`;
  }
  return `blocked by ${blockers.map((b) => `#${b}`).join(", ")}, still open`;
}
