# Setting up Lothal on a repo

Lothal runs in your repo's GitHub Actions, on **your own** Claude account. It never ships with a token, and a fork never inherits one: GitHub doesn't copy secrets into forks.

## Starting a new project

For an empty repo, start with the `start-project` skill in your own Claude Code session, before `init`. It asks what you're building and which stack you want (yours is always the one used; it only suggests one if you leave it open), runs that stack's own scaffolder, writes `AGENTS.md`, `docs/PRD.md`, `docs/DESIGN.md` and `docs/ARCHITECTURE.md`, builds the first feature with you as the pattern the rest copy, and runs `init`. The scaffolder and `init` are plain commands; only the questions, the docs and the first feature use your Claude subscription. On a repo with code but no `AGENTS.md`, it drafts the docs from the code instead.

To make the skill available in Claude Code, link it once from the kit:

```bash
mkdir -p ~/.claude/skills && ln -s ~/.lothal/kit/skills/start-project ~/.claude/skills/start-project
```

Then open Claude Code in the new repo and run `/start-project`. To skip the questions, put your answers in `docs/brief.yaml` first, shaped like `skills/start-project/brief.example.yaml`.

## 1. Run init

```bash
git clone https://github.com/lothal-dev/lothal ~/.lothal/kit
pnpm --dir ~/.lothal/kit install --prod --ignore-scripts
cd path/to/your-repo
node ~/.lothal/kit/packages/cli/src/cli.ts init --allow-prs
```

It writes `factory.yaml`, the issue form and the workflows (it keeps any that exist unless you pass `--force`), creates the labels, prints what's left and runs `doctor`. The steps below are what it automates, plus the token, which only you can create.

## 2. Add your Claude token

Lothal uses Claude Code (or [Copilot for building or reviewing](#building-or-reviewing-with-copilot)), with a Claude subscription token (Pro, Max, Team or Enterprise), billed to that plan's Claude Code usage. Claude Console API keys aren't wired into the workflow yet.

Run this in a terminal where Claude Code is signed in to the account that should pay:

```bash
claude auth status                 # check this is the right account
claude setup-token                 # copy the whole token it prints, every line
pbpaste | tr -d ' \n' | wc -c      # about 108 characters; fewer means it was cut off
pbpaste | tr -d ' \n' | gh secret set CLAUDE_CODE_OAUTH_TOKEN -R <owner>/<repo>
```

`tr` removes the line breaks that a wrapped terminal line adds when you copy. On Linux use `xclip -o` or `wl-paste` instead of `pbpaste`.

Then run the factory workflow with **mode: doctor** (Actions tab, then factory, then Run workflow). Its "Claude token" line shows the token's kind and length, never the token itself.

### Which token is allowed where

- **Your own repos:** your own subscription token is fine. Anthropic's Claude Code docs describe exactly this setup for GitHub Actions.
- **One token per person:** a subscription token belongs to whoever ran `claude setup-token`. Don't share it across an organisation's repos; Anthropic says to use a Claude Console API key for that, which Lothal doesn't support yet.
- **Other people's or customers' repos:** they use their own subscription or API key, never yours. Anthropic doesn't allow routing other people's work through a Pro or Max login.
- **Usage:** every run counts against the account's Claude Code limits. Pro has the smallest limits, so build one issue at a time at first. A run that hits the limit labels the issue `factory-failed` and says so.

### Building or reviewing with Copilot

The builder, the reviewer or both can be GitHub Copilot CLI, on your own Copilot plan. Picking a different tool for each is worth it: a reviewer from another vendor doesn't share the builder's blind spots. Fixes and answers to `@lothal` comments stay on Claude Code, so you still need the Claude token above.

1. In `factory.yaml`, set `agent: copilot` under `build:`, under `review:`, or both. Each step's model is `models.build` or `models.review`, named the way that step's tool names models: for Copilot its full names (for example `gpt-5`). A name only Claude Code uses on a Copilot step, such as `sonnet` or `claude-sonnet-4-5-20250929`, is ignored, and Copilot uses its default. Fixes and answers run on Claude Code, so when Copilot builds they use Claude Code's default model.
2. Make a fine-grained personal access token, owned by your personal account (Settings, Developer settings, Fine-grained tokens), with only the **Copilot Requests** permission and no repository access. Classic `ghp_` tokens don't work with Copilot CLI.
3. `gh secret set COPILOT_GITHUB_TOKEN -R <owner>/<repo>` and paste it. The factory workflow installs Copilot CLI only when `factory.yaml` asks for it, and refuses to build without the secret.

Copilot has no stop hook, so the runner runs `ready` after the session and sends Copilot back with the failure, up to `max_fix_rounds`, all inside `max_minutes`. `max_cost_usd` doesn't apply, and the run record leaves the cost empty.

A Copilot review is read-only: no shell, no writes, no GitHub tools, and only the Copilot token. The PR's own `.github/copilot-instructions.md` and `.github/instructions/` are removed from the review's checkout first, and it runs with `--no-custom-instructions` (no `AGENTS.md`, `CLAUDE.md` or `GEMINI.md`), so a PR can't brief its reviewer. The comment says which tool reviewed. Projects set up before this need `copilot-token: ${{ secrets.COPILOT_GITHUB_TOKEN }}` under `secrets:` in their `factory.yml` (it's in `templates/factory-workflow.yml`).

Not supported yet:

- **Codex:** a ChatGPT login is what makes it cheap, but OpenAI says not to use it in CI on public repos, its `auth.json` has to be written back after every run, and two jobs can't share it. An API key works but is pay per use.
- **Antigravity:** its terms allow headless use, but on a hosted runner only an API key or Google Cloud credentials work, not your subscription login.

## 3. Allow Actions to open pull requests

Settings, then Actions, then General, then "Allow GitHub Actions to create and approve pull requests". Or:

```bash
gh api -X PUT repos/<owner>/<repo>/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
```

## 4. Labels and the board

```bash
node path/to/lothal/packages/cli/src/cli.ts labels
```

This creates the factory's labels, or updates their colours and descriptions. On a board, they map to the usual columns:

| Column      | The issue...                                                    |
| ----------- | --------------------------------------------------------------- |
| Backlog     | is open with no `factory` label                                 |
| To do       | has `factory` (approved); `triaged` means triage found it ready |
| In progress | has `building`: an agent is on it                               |
| In review   | has an open pull request, with `needs-person` or `would-merge`  |
| Done        | is closed by the merged pull request                            |
| Blocked     | has `needs-info` (the author must answer) or `factory-failed`   |

Moving cards on a GitHub Project board to start builds is planned (lothal#1). For now, adding the label is how a build starts.

## 5. Asking for changes on a pull request

A person with write access can ask for changes in two ways:

- a comment starting with `@lothal` (for example `@lothal make the error message shorter`);
- a review with comments, inline or overall.

The builder makes the changes on the same branch and replies with what it did, or why it didn't. Review and the gate then run again.

**A PR someone asked to change waits for that person:** it merges once they approve it, so the gate never merges past them. Approving re-runs the gate.

**An approval from someone with write access, on the latest commit, means a person has looked.** It covers protected files, the size limit and that person's own change requests, and the gate then merges. CI and the Lothal review still have to pass. GitHub's "Approve and run workflows" button isn't an approval: it only lets CI run on a PR the bot opened.

Comments from people without write access are ignored. After 3 rounds the factory stops and leaves the PR to a person.

## 6. When builds start

- **On events, right away.** Opening or editing an issue starts triage. So does a reply on a `needs-info` issue from someone who can push: triage rewrites the issue body from the reply (the build reads only the body), keeps the original text folded at the end, lists what it changed, and checks it again. "Use good defaults" lets it take its own suggestions. Replies from anyone else start nothing. Projects set up before this need the `issue_comment` trigger from `templates/triage-workflow.yml` in their `triage.yml`. Adding `factory` starts a build. A comment or review on a factory PR starts an answer.
- **Splitting big issues:** when triage finds an issue too big, it suggests smaller ones. A reply of "split it" from someone who can push creates them as sub-issues of the original, in build order with blocked-by links, and triages each. With `intake.auto_split: collaborators`, triage splits issues from people who can push without waiting for the reply. A part built later counts the approval of the person who asked for the split (or the original's author), and the original closes when every part is done. A part closed as not planned leaves the original for a person. Projects set up before this need the job's `concurrency` block and the `if:` line from `templates/triage-workflow.yml` in their `triage.yml`: a comment then waits for a running triage instead of cancelling it halfway through a split, and an edit to a part triages it again.
- **Automatic approval (optional):** with `intake.auto_build: collaborators`, triage adds `factory` itself when it finds an issue from someone with write access ready, and starts the build. Issues from anyone else always wait for a person, because a public repo lets anyone open issues and builds spend your subscription.
- **A scheduled sweep (optional):** uncomment `schedule` in `factory.yml` to run hourly and pick up approved issues a run missed. A sweep with nothing to do takes about half a minute of Actions time, which is free on public repos.

## 7. Start a build

Write an issue with the form, then add the `factory` label. To retry a failed issue, remove `factory-failed` and add `factory` again.

When one issue needs another built first, mark it blocked by that issue: GitHub's own "blocked by" link, or a `Blocked by #N` line in the issue. A run skips it while any issue blocking it is open, and the factory starts again as soon as the last one closes, whether the gate merged it or a person did. When every part of a split issue is closed, the original closes too. Issues that block each other in a circle are reported once and never built. Projects set up before this need `closed` added to the `issues` trigger in their `factory.yml`, with the matching lines from `templates/factory-workflow.yml`.

## 8. Staying up to date

Each lothal workflow is pinned to a kit commit, so a change to lothal reaches your gate only after someone here has seen it. `lothal upgrade` moves every pin to the kit's latest pushed commit; check the diff, run `ready`, then commit.

`init` also writes `lothal-upgrade.yml`, which checks once a day (or when you run it by hand). When lothal has moved on:

- **With an `LOTHAL_UPGRADE_TOKEN` secret**, it opens one pull request, `lothal/upgrade`, that moves the pins and lists the kit's commits since the old ones. Later checks update that same PR. GitHub doesn't let the Actions token change workflow files, so this needs its own token: a fine-grained token for this repo with Contents, Pull requests and Workflows set to write. A PR opened with it also starts your CI, which one opened by the Actions token wouldn't.
- **Without it**, it opens one issue, "lothal update available", with the same list and the command to run.

The PR touches `.github/`, so the gate never merges it: a person does.

## 9. Scoring the reviewer

To find out how often the reviewer catches real bugs, and whether a cheaper model would do, list merged PRs whose defects you already know in `evals/known-bugs.json` (see [the example](../evals/example-known-bugs.json); mark a PR with no defects `"clean": true`). `lothal score-review --set evals/known-bugs.json --model <current>,<cheaper>` reviews every PR with each model, using the same prompt, without posting anything. It prints caught, missed and false alarms per model, and saves the result in the run records. Each review costs as much as a normal one, so run it in Actions on the project's own token: for example, a `workflow_dispatch` job that runs it the way the factory workflow runs `lothal review`.
