# Contributing to lightsout

Thanks for helping. Lightsout is early, so issues that describe a real problem are as useful as code.

## Two ways in

| You are                           | How you work                                               | Whose Claude account runs the factory                                                                                                     |
| --------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **An outside contributor**        | Fork the repo, work in your fork, open a pull request here | Yours, in your fork. Set your own `CLAUDE_CODE_OAUTH_TOKEN` secret there ([docs/setup.md](docs/setup.md)).                                |
| **A collaborator** (write access) | Branch in this repo                                        | The repo owner's. Adding the `factory` label starts a build on their subscription, so write access is only for people they trust with it. |

## What runs on your pull request

- **CI runs** (`pnpm ready`: format, lint, types and tests). For a first-time contributor, a maintainer may need to approve the run.
- **No secrets reach it.** GitHub doesn't give secrets to workflows started by a pull request from a fork, so the factory never builds, reviews or merges a fork's pull request by itself.
- **A maintainer reviews it.** They may also start a lightsout review of it, on their account.

## Issues

- Open issues with the form, and fill in **Done when**: each line is something a person or a test can check.
- Issues you open in your fork stay in your fork. To propose work for this repo, open the issue here.
- Only a maintainer adds the `factory` label. Triage may comment first with questions.

## Working on the code

```bash
pnpm install
pnpm ready   # format, lint, types and tests: must pass before a pull request
```

- Node 24 and pnpm 10, as pinned in `.nvmrc` and `package.json`.
- Keep pull requests small: one change a reviewer can read in one sitting.
- Code and docs are in plain English. The agent-facing guide is [AGENTS.md](AGENTS.md).

## Licence

By contributing you agree that your contribution is licensed under [Apache-2.0](LICENSE).
