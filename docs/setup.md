# Setting up lightsout on a repo

Lightsout runs in your repo's GitHub Actions, on **your own** Claude account. It never ships with a token, and a fork never inherits one: GitHub doesn't copy secrets into forks.

## 1. Check the repo is ready

```bash
node path/to/lightsout/packages/cli/src/cli.ts doctor
```

It checks the GitHub login, `factory.yaml`, the issue form, the `factory` label, CI and the `ready` command. It uses no Claude.

## 2. Add your Claude token

Lightsout uses Claude Code, the only supported agent for now. Pick one of these:

| You have                            | Secret to set                                            | Billed to                     |
| ----------------------------------- | -------------------------------------------------------- | ----------------------------- |
| Claude Pro, Max, Team or Enterprise | `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`      | Your plan's Claude Code usage |
| A Claude Console API key            | `CLAUDE_CODE_OAUTH_TOKEN` set to the key (`sk-ant-api…`) | API usage                     |

For a subscription token, run this in a terminal where Claude Code is signed in to the account that should pay:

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
- **One token per person:** a subscription token belongs to whoever ran `claude setup-token`. Don't share it across an organisation's repos; use an API key from the Claude Console for that.
- **Other people's or customers' repos:** they use their own subscription or API key, never yours. Anthropic doesn't allow routing other people's work through a Pro or Max login.
- **Usage:** every run counts against the account's Claude Code limits. Pro has the smallest limits, so build one issue at a time at first. A run that hits the limit labels the issue `factory-failed` and says so.

## 3. Allow Actions to open pull requests

Settings, then Actions, then General, then "Allow GitHub Actions to create and approve pull requests". Or:

```bash
gh api -X PUT repos/<owner>/<repo>/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
```

## 4. Start a build

Write an issue with the form, then add the `factory` label. To retry a failed issue, remove `factory-failed` and add `factory` again.
