// Pure helpers for the reviewer: verdict and the PR comment.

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

/** "clean" only when every Done-when line is met, nothing is found and no gate file is touched. */
export function verdict(review: Review): "clean" | "flag" {
  const allMet = review.done_when.length > 0 && review.done_when.every((d) => d.status === "met");
  const realFindings = review.findings.filter(
    (f) => f.confidence !== "low" && f.severity !== "nit",
  );
  return allMet && realFindings.length === 0 && !review.touches_gate_files ? "clean" : "flag";
}

/** Pulls the JSON object out of the reviewer's reply, with or without a code fence. */
export function parseReview(text: string): Review {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const raw = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const review = JSON.parse(raw) as Review;
  if (!Array.isArray(review.done_when) || !Array.isArray(review.findings)) {
    throw new Error("The reviewer's reply is missing done_when or findings.");
  }
  return review;
}

const STATUS = { met: "✅ met", not_met: "❌ not met", unclear: "❔ can't tell" } as const;

export function reviewComment(review: Review): string {
  const v = verdict(review);
  const lines = [
    "## lightsout review",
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
  if (review.touches_gate_files)
    lines.push("", "Touches the gate's own files, so a person must review it.");
  lines.push(
    "",
    "<sub>Reviewer: a separate Claude session with read-only tools that never saw the build.</sub>",
  );
  return lines.join("\n");
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
