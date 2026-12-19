// Audits of merged changes: what kind of change a PR is, how an audit is written down, and the
// record per kind that decides whether that kind may merge by itself.
import { matchGlob } from "./config.ts";

export interface AuditEntry {
  pr: number;
  /** The kinds of change the PR touched, from its files. */
  kinds: string[];
  /** "clean": a careful reviewer wouldn't have blocked it. "defect": they would. "miss": found later (revert, rollback, hotfix). */
  call: "clean" | "defect" | "miss";
  reason: string;
  auditor: string;
  at: string;
  /** When the PR merged, so the record can be read in merge order. */
  mergedAt?: string;
}

export interface KindRecord {
  kind: string;
  audits: number;
  misses: number;
  /** Clean audits since the last miss, in merge order. */
  cleanInRow: number;
}

/** The kinds a set of files belongs to. A file that matches no kind counts as "other". */
export function kindsOf(files: string[], kinds: Record<string, string[]>): string[] {
  const found = new Set<string>();
  for (const file of files) {
    const hit = Object.entries(kinds).filter(([, globs]) => globs.some((g) => matchGlob(file, g)));
    if (hit.length === 0) found.add("other");
    for (const [name] of hit) found.add(name);
  }
  return [...found].sort();
}

const MARKER = /<!-- lightsout-audit: (\{.*?\}) -->/;

/** The hidden line an audit comment carries, so any later run can rebuild the record. */
export function auditMarker(entry: AuditEntry): string {
  return `<!-- lightsout-audit: ${JSON.stringify(entry)} -->`;
}

export function parseAuditMarker(body: string): AuditEntry | undefined {
  const m = MARKER.exec(body);
  if (!m) return undefined;
  try {
    const e = JSON.parse(m[1]!) as AuditEntry;
    if (typeof e.pr !== "number" || !Array.isArray(e.kinds)) return undefined;
    if (!["clean", "defect", "miss"].includes(e.call)) return undefined;
    return e;
  } catch {
    return undefined;
  }
}

/** The record per kind: audits, misses, and clean audits in a row since the last miss. */
export function summarize(entries: AuditEntry[]): KindRecord[] {
  // Merge order first; for one PR, the audit before a miss found later.
  const ordered = [...entries].sort(
    (a, b) => (a.mergedAt ?? a.at).localeCompare(b.mergedAt ?? b.at) || a.at.localeCompare(b.at),
  );
  const byKind = new Map<string, KindRecord>();
  for (const e of ordered) {
    for (const kind of e.kinds) {
      const r = byKind.get(kind) ?? { kind, audits: 0, misses: 0, cleanInRow: 0 };
      if (e.call === "clean") {
        r.audits += 1;
        r.cleanInRow += 1;
      } else {
        // A miss found later isn't a new audit, but it still breaks the run.
        if (e.call === "defect") r.audits += 1;
        r.misses += 1;
        r.cleanInRow = 0;
      }
      byKind.set(kind, r);
    }
  }
  return [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

/** The comment that records an audit. */
export function auditComment(entry: AuditEntry): string {
  const what =
    entry.call === "clean"
      ? "No defect"
      : entry.call === "defect"
        ? "Defect a careful reviewer would have blocked"
        : "Miss found after the merge";
  return [
    `## lightsout audit: ${what}`,
    "",
    `Kinds: ${entry.kinds.join(", ")}. By ${entry.auditor}.`,
    "",
    entry.reason,
    auditMarker(entry),
  ].join("\n");
}
