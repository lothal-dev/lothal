# Lothal

**Issues in. Checked pull requests out.**

A software factory for small teams. Lothal turns GitHub issues into checked pull requests, and earns auto-merge one kind of change at a time from audits of what was merged.

Named after Lothal, a planned town of the Indus Valley built around its dockyard and workshops: a place made for making things.

> **Status:** early. It runs on [fc-mono](https://github.com/lothal-dev/fc-mono); setup is still by hand.

## How it works

1. An issue is written with the issue form: what is wrong, **Done when**, not in scope.
2. A maintainer adds the `factory` label. The issue text at that moment is what the agent reads.
3. One agent builds the change. A stop hook runs the project's `ready` check before a pull request can open.
4. CI runs `ready` again, a second reviewer reviews, and the gate decides: merge, or flag for a person.
5. Audits of merged changes decide which kinds of change may merge by themselves.

## Setting it up

From the repo you want the factory in:

```bash
git clone https://github.com/lothal-dev/lothal ~/.lothal/kit
pnpm --dir ~/.lothal/kit install --prod --ignore-scripts
node ~/.lothal/kit/packages/cli/src/cli.ts init --allow-prs
```

`init` does the following:

- Writes `factory.yaml`, guessing the install and ready commands from your lockfile.
- Writes the issue form and the two workflows, pinned to the kit's commit.
- Creates the labels and lets GitHub Actions open pull requests.
- Prints what's left, usually just your Claude token, as copyable commands.
- Ends with `doctor`.

Then commit and push the new files.

Lothal runs in GitHub Actions on your own Claude account. Claude Code builds and reviews by default; GitHub Copilot CLI can build or review instead, on your own Copilot plan. Forks don't inherit secrets, so each fork sets its own token. The full steps, and which token to use where, are in [docs/setup.md](docs/setup.md).

## What's in here (planned)

| Folder               | Contents                                                                             |
| -------------------- | ------------------------------------------------------------------------------------ |
| `.github/workflows/` | Reusable workflows, one per station                                                  |
| `skills/`            | Each station's know-how as an agent skill                                            |
| `templates/`         | Issue form, `factory.yaml`, `AGENTS.md` starter, review config, merge-policy presets |
| `hooks/`             | The stop hook that runs `ready` before a pull request                                |
| `prompts/`           | Planner, hidden-test writer, reviewer, scope judge                                   |
| `packages/cli/`      | `lothal audit`, then `doctor` and `init`                                             |
| `docs/`              | The setup playbook                                                                   |

## Contributing

Fork and open a pull request, or ask for collaborator access. What runs where, and whose Claude account it uses: [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

```bash
pnpm install
pnpm ready   # format, lint and tests
```

## Licence

[Apache-2.0](LICENSE).
