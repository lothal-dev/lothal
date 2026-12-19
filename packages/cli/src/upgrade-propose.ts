// upgrade --propose: turn a re-pin into one pull request, or one issue when the PR can't be pushed.
import { relative } from "node:path";
import { defaultBranch, log, repoName, run } from "./shared.ts";
import { kitRepo, type UpgradeResult } from "./upgrade.ts";

export const UPGRADE_BRANCH = "lightsout/upgrade";
export const ISSUE_TITLE = "lightsout update available";

/** The PR or issue text for an upgrade. */
export function upgradeBody(
  result: Pick<UpgradeResult, "from" | "target" | "commits" | "problem">,
  kit: string,
  via: "pr" | "issue",
): string {
  const short = (sha?: string) => sha?.slice(0, 7) ?? "?";
  if (result.problem)
    return [
      `The daily check couldn't move this repo to lightsout ${short(result.target)}:`,
      "",
      `> ${result.problem}`,
      "",
      "Fix that, then run `lightsout upgrade` and commit the result.",
    ].join("\n");
  const compare = result.from
    ? `https://github.com/${kit}/compare/${result.from}...${result.target}`
    : `https://github.com/${kit}/commit/${result.target}`;
  const lines = result.commits
    .split("\n")
    .filter(Boolean)
    .map((line) => `- ${line}`);
  return [
    `lightsout has moved from ${short(result.from)} to ${short(result.target)} (${compare}).`,
    "",
    lines.length ? lines.join("\n") : "- (no commit list)",
    "",
    via === "pr"
      ? "This PR moves both pins in each lightsout workflow. It touches `.github/`, so the gate never merges it: check the changes above, then merge it yourself."
      : [
          "The daily check can't open a pull request: GitHub doesn't let the Actions token change workflow files.",
          "Either run `lightsout upgrade` and commit the result, or add an `LIGHTSOUT_UPGRADE_TOKEN` secret (a token allowed to change workflows) so the next check opens the PR itself.",
        ].join(" "),
  ].join("\n");
}

/** Opens or updates the one upgrade PR (with a token that may push workflows) or issue. */
export function proposeUpgrade(result: UpgradeResult, cwd: string): void {
  const repo = repoName(cwd);
  const kit = kitRepo();
  const existing = openUpgradeIssue(cwd);
  if (!result.problem && result.files.length === 0) {
    if (existing) {
      run("gh", ["issue", "close", String(existing), "--comment", "Up to date now."], cwd);
      log(`closed #${existing}: already up to date`);
    }
    return;
  }
  const pushToken = process.env.LIGHTSOUT_UPGRADE_TOKEN;
  if (!result.problem && pushToken) {
    // Only the push and the PR use the upgrade token; the issue calls keep the Actions token.
    const withToken = { ...process.env, GH_TOKEN: pushToken };
    const body = upgradeBody(result, kit, "pr");
    run("git", ["checkout", "-B", UPGRADE_BRANCH], cwd);
    run("git", ["add", ...result.files.map((f) => relative(cwd, f))], cwd);
    run("git", ["commit", "-m", `lightsout: update to ${result.target.slice(0, 7)}`], cwd);
    run("git", ["push", "--force", "origin", UPGRADE_BRANCH], cwd, withToken);
    const open = run(
      "gh",
      [
        "pr",
        "list",
        "--head",
        UPGRADE_BRANCH,
        "--state",
        "open",
        "--json",
        "number",
        "--jq",
        ".[0].number",
      ],
      cwd,
    );
    const title = `lightsout: update to ${result.target.slice(0, 7)}`;
    // With the upgrade token, so the PR starts the project's CI (one by the Actions token wouldn't).
    if (open) run("gh", ["pr", "edit", open, "--title", title, "--body", body], cwd, withToken);
    else
      run(
        "gh",
        [
          "pr",
          "create",
          "--base",
          defaultBranch(cwd),
          "--head",
          UPGRADE_BRANCH,
          "--title",
          title,
          "--body",
          body,
        ],
        cwd,
        withToken,
      );
    log(`${open ? "updated" : "opened"} the upgrade PR on ${repo}`);
    if (existing)
      run(
        "gh",
        ["issue", "close", String(existing), "--comment", "A pull request is open for it now."],
        cwd,
      );
    return;
  }
  const body = upgradeBody(result, kit, "issue");
  if (existing) run("gh", ["issue", "edit", String(existing), "--body", body], cwd);
  else run("gh", ["issue", "create", "--title", ISSUE_TITLE, "--body", body], cwd);
  log(`${existing ? "updated" : "opened"} the "${ISSUE_TITLE}" issue on ${repo}`);
}

/** The open upgrade issue the factory itself opened, if any. Anyone could open one with that title. */
function openUpgradeIssue(cwd: string): number | undefined {
  const found = JSON.parse(
    run(
      "gh",
      [
        "issue",
        "list",
        "--state",
        "open",
        "--search",
        `"${ISSUE_TITLE}" in:title`,
        "--json",
        "number,title,author",
      ],
      cwd,
    ),
  ) as Array<{ number: number; title: string; author: { login: string; is_bot?: boolean } }>;
  return found.find((i) => i.title === ISSUE_TITLE && i.author.login.includes("github-actions"))
    ?.number;
}
