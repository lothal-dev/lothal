// The free, deterministic part of triage: no model needed to see a missing section.
import { parseDoneWhen } from "./issue.ts";

const VAGUE =
  /\b(works?( well| properly| correctly)?|looks? (good|nice|right)|is fast|user[- ]friendly|as expected|etc\.?)\s*\.?$/i;

export interface FormCheck {
  ok: boolean;
  problems: string[];
}

export function formCheck(title: string, body: string): FormCheck {
  const problems: string[] = [];
  const doneWhen = parseDoneWhen(body);
  if (doneWhen.length === 0) {
    problems.push(
      'Add a "Done when" section: one checkable outcome per line, for example "₹10,00,000 at 9% for 20 years gives an EMI of ₹8,997".',
    );
  }
  for (const line of doneWhen) {
    if (VAGUE.test(line))
      problems.push(`"${line}" can't be checked. Say what a user sees, with an example.`);
  }
  if (doneWhen.length > 10) {
    problems.push(
      `${doneWhen.length} "Done when" lines is a lot for one change. Consider splitting the issue.`,
    );
  }
  if (title.trim().length < 8) problems.push("Give the issue a title that says what changes.");
  return { ok: problems.length === 0, problems };
}

export interface Triage {
  ready: boolean;
  summary: string;
  questions: string[];
  done_when_problems: { line: string; problem: string }[];
  size: "small" | "split";
  split_into: string[];
  duplicate_of: number | null;
  kind: string;
}

export const TRIAGE_MARKER = "<!-- lightsout:triage -->";

export function triageComment(result: {
  form: FormCheck;
  triage?: Triage;
  /** True when auto_build will approve it: the factory starts without a person. */
  autoBuild?: boolean;
}): string {
  const lines = [TRIAGE_MARKER, "## lightsout triage", ""];
  if (!result.form.ok) {
    lines.push(
      "**Not ready yet.** Before the factory can build this:",
      "",
      ...result.form.problems.map((p) => `- ${p}`),
    );
  } else if (!result.triage) {
    lines.push(
      "**The form is complete.** The model check was skipped (no Claude token), so a maintainer should read it before adding the `factory` label.",
    );
  } else {
    const t = result.triage;
    lines.push(
      t.ready
        ? result.autoBuild
          ? "**Ready for the factory.** It starts building now (auto_build)."
          : "**Ready for the factory.** A maintainer can add the `factory` label."
        : "**Not ready yet.**",
      "",
      t.summary,
    );
    if (t.questions.length > 0)
      lines.push("", "### Questions", "", ...t.questions.map((q) => `- ${q}`));
    if (t.done_when_problems.length > 0) {
      lines.push(
        "",
        "### Done when",
        "",
        ...t.done_when_problems.map((d) => `- \`${d.line}\`: ${d.problem}`),
      );
    }
    if (t.size === "split" && t.split_into.length > 0) {
      lines.push(
        "",
        "### Too big for one change. Suggested split",
        "",
        ...t.split_into.map((s) => `- ${s}`),
      );
    }
    if (t.duplicate_of) lines.push("", `Looks like a duplicate of #${t.duplicate_of}.`);
  }
  lines.push("", "<sub>Edit the issue and triage runs again. Triage never starts a build.</sub>");
  return lines.join("\n");
}
