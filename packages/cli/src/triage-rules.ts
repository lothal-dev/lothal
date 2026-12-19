// The free, deterministic part of triage: no model needed to see a missing section.
import { ORIGINAL_MARKER, parseDoneWhen } from "./issue.ts";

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
  /** What triage changed in the issue from a reply. */
  changes?: string[];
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
        "",
        'Reply "split it" (if you can push to this repository) and triage creates these as sub-issues, built in order.',
      );
    }
    if (t.duplicate_of) lines.push("", `Looks like a duplicate of #${t.duplicate_of}.`);
  }
  if (result.changes?.length)
    lines.push(
      "",
      "### Updated the issue from your reply",
      "",
      ...result.changes.map((c) => `- ${c}`),
      "",
      'The text before the change is under "Original text" at the end of the issue.',
    );
  lines.push(
    "",
    "<sub>Edit the issue, or reply here if you can push to this repository, and triage runs again. Triage never starts a build.</sub>",
  );
  return lines.join("\n");
}

/** Who may answer triage in a reply: people who can push, as the rest of the factory trusts. */
export const CAN_PUSH = ["OWNER", "MEMBER", "COLLABORATOR"];

export interface IssueComment {
  body: string;
  created_at: string;
  author_association: string;
  user: { login: string; type: string } | null;
}

/**
 * Replies that answer triage: from people who can push, never a bot, posted after triage last
 * wrote its comment. Anyone else's reply is for a person to read, not a change to the issue.
 */
export function peopleReplies(comments: IssueComment[], since: string): IssueComment[] {
  return comments.filter(
    (c) =>
      c.created_at > since &&
      c.user?.type !== "Bot" &&
      CAN_PUSH.includes(c.author_association) &&
      !c.body.includes(TRIAGE_MARKER),
  );
}

/**
 * The rewritten body, with the person's own text kept below it, folded. After a second rewrite
 * the very first text is the one kept, so the person's words are never lost.
 */
export function keepOriginal(newBody: string, oldBody: string): string {
  const at = oldBody.indexOf(ORIGINAL_MARKER);
  const original =
    at >= 0
      ? oldBody.slice(at)
      : [
          ORIGINAL_MARKER,
          "<details><summary>Original text</summary>",
          "",
          oldBody,
          "",
          "</details>",
        ].join("\n");
  const cut = newBody.indexOf(ORIGINAL_MARKER);
  return `${(cut >= 0 ? newBody.slice(0, cut) : newBody).trimEnd()}\n\n${original}`;
}
