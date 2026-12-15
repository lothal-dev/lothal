// cleanup: tidies what the factory left behind. Runs at the start of every backlog run, which
// holds the factory's queue, so nothing else is building at the time.
import { log, run, setLabel } from "./shared.ts";
import { linkedIssue } from "./issue.ts";

export interface Leftovers {
  /** Open factory PRs whose issue was closed without them. */
  prsToClose: number[];
  /** factory/issue-N branches with no open PR whose issue is closed. */
  branchesToDelete: string[];
  /** Issues still labelled building. */
  staleBuilding: number[];
}

export function findLeftovers(input: {
  openPrs: { number: number; headRefName: string; body: string }[];
  branches: string[];
  closedIssues: Set<number>;
  building: number[];
}): Leftovers {
  const prBranches = new Set(input.openPrs.map((p) => p.headRefName));
  const issueOf = (branch: string) => Number(/^factory\/issue-(\d+)$/.exec(branch)?.[1] ?? 0);
  return {
    prsToClose: input.openPrs
      .filter(
        (p) =>
          issueOf(p.headRefName) &&
          input.closedIssues.has(linkedIssue(p.body) || issueOf(p.headRefName)),
      )
      .map((p) => p.number),
    branchesToDelete: input.branches.filter(
      (b) => issueOf(b) > 0 && !prBranches.has(b) && input.closedIssues.has(issueOf(b)),
    ),
    staleBuilding: input.building,
  };
}

export function cleanup(cwd: string): Leftovers {
  const json = <T>(args: string[]) => JSON.parse(run("gh", args, cwd) || "[]") as T;
  const openPrs = json<{ number: number; headRefName: string; body: string }[]>([
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,headRefName,body",
  ]);
  const branches = run("git", ["ls-remote", "--heads", "origin", "factory/issue-*"], cwd)
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("refs/heads/")[1]!);
  const wanted = new Set(
    [
      ...openPrs.map(
        (p) => linkedIssue(p.body) || Number(/issue-(\d+)/.exec(p.headRefName)?.[1] ?? 0),
      ),
      ...branches.map((b) => Number(/issue-(\d+)/.exec(b)?.[1] ?? 0)),
    ].filter(Boolean),
  );
  const closedIssues = new Set<number>();
  for (const n of wanted) {
    try {
      if (
        run("gh", ["issue", "view", String(n), "--json", "state", "-q", ".state"], cwd) === "CLOSED"
      )
        closedIssues.add(n);
    } catch {
      // Not an issue (deleted or a PR number): leave it.
    }
  }
  const building = json<{ number: number }[]>([
    "issue",
    "list",
    "--state",
    "open",
    "--label",
    "building",
    "--json",
    "number",
  ]).map((i) => i.number);
  const found = findLeftovers({ openPrs, branches, closedIssues, building });
  const outcome = (what: string, fn: () => void) => {
    try {
      fn();
      log(`cleanup: ${what}: done`);
    } catch (error) {
      log(
        `cleanup: ${what}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      );
    }
  };
  for (const pr of found.prsToClose) {
    outcome(`closed PR #${pr} (its issue was closed)`, () =>
      run(
        "gh",
        [
          "pr",
          "close",
          String(pr),
          "--delete-branch",
          "--comment",
          "Closed by lightsout: the issue was closed without this PR.",
        ],
        cwd,
      ),
    );
  }
  for (const branch of found.branchesToDelete) {
    outcome(`deleted branch ${branch}`, () =>
      run("git", ["push", "origin", "--delete", branch], cwd),
    );
  }
  for (const n of found.staleBuilding) {
    outcome(`removed a stale building label from #${n}`, () =>
      setLabel("issue", n, "building", false, cwd),
    );
  }
  return found;
}
