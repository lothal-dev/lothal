// Pure helpers for the reviewer: reading its reply, the verdict and the PR comment.

export interface Review {
  done_when: { line: string; status: "met" | "not_met" | "unclear"; evidence: string }[];
  findings: {
    severity: "major" | "minor" | "nit";
    file: string;
    line: number;
    problem: string;
    confidence: "high" | "medium" | "low";
  }[];
  touches_gate_files: boolean;
  summary: string;
}

/**
 * What a review holds against the change: the findings that count (not nits, not low confidence)
 * and the Done-when lines it didn't find met, whether not met or not confirmed.
 */
export function flagCounts(review: Review): { blocking: number; unmet: number } {
  return {
    blocking: review.findings.filter((f) => f.confidence !== "low" && f.severity !== "nit").length,
    unmet: review.done_when.filter((d) => d.status !== "met").length,
  };
}

/** "clean" only when every Done-when line is met, nothing is found and no gate file is touched. */
export function verdict(review: Review): "clean" | "flag" {
  const { blocking, unmet } = flagCounts(review);
  return review.done_when.length > 0 && unmet === 0 && blocking === 0 && !review.touches_gate_files
    ? "clean"
    : "flag";
}

/**
 * Pulls a JSON object out of a model's reply. The reply may be bare JSON, JSON with words around
 * it, or JSON in a code fence, and the JSON itself may quote a code fence, so the whole reply is
 * tried before any fence inside it.
 */
export function extractJson(text: string): Record<string, unknown> {
  const candidates = [text.trim(), text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const fence of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(fence[1]!);
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value as Record<string, unknown>;
    } catch {
      // Try the next reading.
    }
  }
  throw new Error("The reply holds no JSON object.");
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * Reads the reviewer's reply and checks its shape. A value outside the allowed set becomes the
 * one that gets a person's attention ("unclear", "major", "medium"), never the one that passes.
 */
export function parseReview(text: string): Review {
  const raw = extractJson(text);
  if (!Array.isArray(raw.done_when) || !Array.isArray(raw.findings)) {
    throw new Error("The reviewer's reply is missing done_when or findings.");
  }
  const entry = (value: unknown, key: string): Record<string, unknown> => {
    const item = value as Record<string, unknown> | null;
    if (typeof item !== "object" || item === null || typeof item[key] !== "string")
      throw new Error(`The reviewer's reply has an entry without "${key}".`);
    return item;
  };
  return {
    done_when: raw.done_when.map((value) => {
      const d = entry(value, "line");
      return {
        line: d.line as string,
        status: oneOf(d.status, ["met", "not_met", "unclear"] as const, "unclear"),
        evidence: typeof d.evidence === "string" ? d.evidence : "",
      };
    }),
    findings: raw.findings.map((value) => {
      const f = entry(value, "problem");
      return {
        severity: oneOf(f.severity, ["major", "minor", "nit"] as const, "major"),
        file: typeof f.file === "string" ? f.file : "",
        line: Number(f.line) || 0,
        problem: f.problem as string,
        confidence: oneOf(f.confidence, ["high", "medium", "low"] as const, "medium"),
      };
    }),
    touches_gate_files: raw.touches_gate_files === true,
    summary: typeof raw.summary === "string" ? raw.summary : "",
  };
}

/** The review recorded when the reviewer's reply can't be used: it always needs a person. */
export function unreadableReview(reason: string): Review {
  return {
    done_when: [],
    findings: [],
    touches_gate_files: false,
    summary: `The reviewer's reply couldn't be used (${reason}), so nothing was checked. A person needs to review this PR.`,
  };
}

function plain(line: string): string {
  return line.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Makes sure the review answers every Done-when line of the issue. A line the reviewer left out
 * is added as "can't tell", so a review that skipped a line is never clean.
 */
export function coverDoneWhen(review: Review, expected: string[]): Review {
  const reported = review.done_when.map((d) => plain(d.line));
  const missing = expected.filter((line) => {
    const want = plain(line);
    return !reported.some(
      (got) => got === want || (got.length >= 20 && (want.includes(got) || got.includes(want))),
    );
  });
  if (missing.length === 0) return review;
  return {
    ...review,
    done_when: [
      ...review.done_when,
      ...missing.map((line) => ({
        line,
        status: "unclear" as const,
        evidence: "The reviewer didn't report on this line.",
      })),
    ],
  };
}

const STATUS = { met: "✅ met", not_met: "❌ not met", unclear: "❔ can't tell" } as const;

/** A page of the deploy preview the reviewer saw. */
export interface PreviewLink {
  page: string;
  url: string;
}

export function reviewComment(
  review: Review,
  headSha?: string,
  preview: PreviewLink[] = [],
  reviewer = "Claude",
): string {
  const v = verdict(review);
  const lines = [
    "## Lothal review",
    "",
    v === "clean"
      ? "**Verdict: clean.** Every Done-when line is met and nothing was found."
      : "**Verdict: needs a person.**",
    "",
    review.summary,
    "",
    "### Done when",
    "",
    "| Line | Status | Evidence |",
    "| --- | --- | --- |",
    ...review.done_when.map(
      (d) => `| ${cell(d.line)} | ${STATUS[d.status]} | ${cell(d.evidence)} |`,
    ),
  ];
  if (review.findings.length > 0) {
    lines.push("", "### Findings", "");
    for (const f of review.findings) {
      lines.push(
        `- **${f.severity}** (${f.confidence} confidence) \`${f.file}:${f.line}\`: ${f.problem}`,
      );
    }
  }
  if (preview.length > 0)
    lines.push(
      "",
      "### Preview",
      "",
      ...preview.map((p) => `- [\`${p.page}\`](${p.url}) (checked at phone width)`),
    );
  if (review.touches_gate_files)
    lines.push("", "Touches the gate's own files, so a person must review it.");
  lines.push(
    "",
    `<sub>Reviewer: a separate ${reviewer} session with read-only tools that never saw the build.</sub>`,
  );
  if (headSha) lines.push("", reviewMarker(headSha, v, review.findings.length, flagCounts(review)));
  return lines.join("\n");
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

const MARKER =
  /<!-- lothal:review sha=([0-9a-f]{40}) verdict=(clean|flag) findings=(\d+)(?: blocking=(\d+) unmet=(\d+))? -->/g;

/** The verdict as the gate reads it. `blocking` and `unmet` are missing from older review comments. */
export interface ReviewVerdict {
  verdict: "clean" | "flag";
  findings: number;
  blocking?: number;
  unmet?: number;
}

/** A hidden line in the review comment, so a later gate run (a fresh runner) can find the verdict. */
export function reviewMarker(
  sha: string,
  v: "clean" | "flag",
  findings: number,
  counts?: { blocking: number; unmet: number },
): string {
  const why = counts ? ` blocking=${counts.blocking} unmet=${counts.unmet}` : "";
  return `<!-- lothal:review sha=${sha} verdict=${v} findings=${findings}${why} -->`;
}

/** The verdict a review comment recorded for this exact commit, if it has one. */
export function parseReviewMarker(body: string, sha: string): ReviewVerdict | undefined {
  // The factory appends its marker last. Text above it comes from the model and could quote one.
  const m = [...body.matchAll(MARKER)].at(-1);
  if (!m || m[1] !== sha) return undefined;
  const found: ReviewVerdict = { verdict: m[2] as "clean" | "flag", findings: Number(m[3]) };
  if (m[4] !== undefined) {
    found.blocking = Number(m[4]);
    found.unmet = Number(m[5]);
  }
  return found;
}
