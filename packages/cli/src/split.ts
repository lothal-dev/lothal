// Creates the sub-issues of a split: in order, linked to the parent as GitHub sub-issues, with
// blocked-by links between them so the factory builds each one after the ones it needs.
import { errorText, log, run } from "./shared.ts";
import { type Part, partBlockers, splitMarker } from "./split-rules.ts";

function issueId(repo: string, n: number, cwd: string): string {
  return run("gh", ["api", `repos/${repo}/issues/${n}`, "--jq", ".id"], cwd);
}

/**
 * Creates the parts and links them. `inherited` is what the parent still waits on; every part
 * waits on it too. A link GitHub refuses is logged; the issues still stand.
 */
export function createParts(
  repo: string,
  parent: number,
  parts: Part[],
  by: string,
  cwd: string,
  inherited: number[] = [],
): { number: number; title: string; after: number[] }[] {
  const made: { number: number; title: string; after: number[] }[] = [];
  for (const part of parts) {
    const after = part.after.map((i) => made[i]!.number);
    const blockers = partBlockers(inherited, after);
    // Also as a line in the body, which the factory reads even if GitHub refuses the link below.
    // Under a heading of their own, so a Done when section at the end of the part stops before them.
    const blocked = blockers.length
      ? `\n\nBlocked by ${blockers.map((n) => `#${n}`).join(", ")}`
      : "";
    const url = run(
      "gh",
      [
        "issue",
        "create",
        "--title",
        part.title,
        "--body",
        `${part.body}\n\n### Split${blocked}\n\n${splitMarker(parent, by)}`,
      ],
      cwd,
    );
    const number = Number(/\/issues\/(\d+)/.exec(url)?.[1]);
    if (!number) throw new Error(`couldn't read the new issue's number from: ${url}`);
    made.push({ number, title: part.title, after });
    const id = issueId(repo, number, cwd);
    const link = (path: string, field: string, value: string, what: string) => {
      try {
        run("gh", ["api", "-X", "POST", path, "-F", `${field}=${value}`], cwd);
      } catch (error) {
        log(`#${number}: couldn't ${what}: ${errorText(error).split("\n")[0]}`);
      }
    };
    link(
      `repos/${repo}/issues/${parent}/sub_issues`,
      "sub_issue_id",
      id,
      `link it under #${parent}`,
    );
    for (const blocker of blockers)
      link(
        `repos/${repo}/issues/${number}/dependencies/blocked_by`,
        "issue_id",
        issueId(repo, blocker, cwd),
        `mark it blocked by #${blocker}`,
      );
    log(`#${parent}: created #${number} ${part.title}`);
  }
  return made;
}
