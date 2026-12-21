// After an issue closes, whoever closed it (the gate, or a person merging a PR or closing it by
// hand): close the original of a split once every part is closed, and start the factory again
// when an approved issue was waiting on the closed one, instead of leaving it to the hourly sweep.
import { parseBlockedBy } from "./blockers.ts";
import { splitDone, splitParentOf } from "./split-rules.ts";
import { defaultBranch, errorText, log, readFactory, run } from "./shared.ts";

/** Issues among `open` that name `closed` as a blocker, in their body or as a GitHub link. */
export function waitingOn(
  closed: number[],
  open: { number: number; body: string; linked: number[] }[],
): number[] {
  return open
    .filter((i) => [...parseBlockedBy(i.body), ...i.linked].some((b) => closed.includes(b)))
    .map((i) => i.number);
}

/** Closes the split original `issue` came from when no part is left open; returns its number. */
function closeSplitParent(repo: string, issue: number, cwd: string): number | undefined {
  try {
    const closed = JSON.parse(
      run(
        "gh",
        [
          "api",
          `repos/${repo}/issues/${issue}`,
          "--jq",
          '{author: .user.login, body: (.body // "")}',
        ],
        cwd,
      ),
    ) as { author: string; body: string };
    const parent = splitParentOf(closed);
    if (!parent) return undefined;
    const state = run(
      "gh",
      ["issue", "view", String(parent), "--json", "state", "-q", ".state"],
      cwd,
    );
    if (state !== "OPEN") return undefined;
    const parts = run(
      "gh",
      [
        "api",
        `repos/${repo}/issues/${parent}/sub_issues`,
        "--paginate",
        "--jq",
        '.[] | "\\(.number) \\(.state) \\(.state_reason // "")"',
      ],
      cwd,
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [number, state, reason] = line.split(" ");
        return { number: Number(number), state: state ?? "", reason };
      });
    // A part GitHub never linked as a sub-issue can't be counted, so it can't close the original.
    if (!splitDone(issue, parts)) return undefined;
    run(
      "gh",
      [
        "issue",
        "close",
        String(parent),
        "--reason",
        "completed",
        "--comment",
        "Every part of the split is done.",
      ],
      cwd,
    );
    log(`#${parent}: closed, every part of the split is done`);
    return parent;
  } catch (error) {
    log(`couldn't check the split #${issue} came from: ${errorText(error).split("\n")[0]}`);
    return undefined;
  }
}

/** Starts the factory when an approved issue was waiting on one of `closed`. */
function startWaiting(repo: string, closed: number[], cwd: string): void {
  const config = readFactory(cwd);
  try {
    const open = JSON.parse(
      run(
        "gh",
        [
          "issue",
          "list",
          "--state",
          "open",
          "--label",
          config.label,
          "--limit",
          "100",
          "--json",
          "number,body",
        ],
        cwd,
      ),
    ) as { number: number; body: string }[];
    const withLinks = open.map((i) => {
      let linked: number[] = [];
      try {
        linked = run(
          "gh",
          ["api", `repos/${repo}/issues/${i.number}/dependencies/blocked_by`, "--jq", ".[].number"],
          cwd,
        )
          .split("\n")
          .filter(Boolean)
          .map(Number);
      } catch {
        // No dependencies API on this host or plan: the body's lines still count.
      }
      return { ...i, linked };
    });
    const waiting = waitingOn(closed, withLinks);
    if (waiting.length === 0) return;
    const list = closed.map((n) => `#${n}`).join(", ");
    if (process.env.GITHUB_ACTIONS !== "true") {
      log(`${waiting.map((n) => `#${n}`).join(", ")} waited on ${list}; run lothal to build`);
      return;
    }
    run(
      "gh",
      ["workflow", "run", config.factoryWorkflow, "--ref", defaultBranch(cwd), "-f", "issue=0"],
      cwd,
    );
    log(
      `${waiting.map((n) => `#${n}`).join(", ")} waited on ${list}: started ${config.factoryWorkflow}`,
    );
  } catch (error) {
    log(
      `couldn't start the issues waiting on #${closed[0]} (${errorText(error).split("\n")[0]}); the next scheduled run picks them up`,
    );
  }
}

export function afterIssueClosed(repo: string, issue: number, cwd: string): void {
  const parent = closeSplitParent(repo, issue, cwd);
  startWaiting(repo, parent ? [issue, parent] : [issue], cwd);
}
