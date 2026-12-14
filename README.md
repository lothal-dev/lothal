# Lightsout

A software factory for small teams. Lightsout turns GitHub issues into checked pull requests, and earns auto-merge one kind of change at a time from audits of what was merged.

> **Status:** early. Nothing here is ready to install yet.

## How it works

1. An issue is written with the issue form: what is wrong, **Done when**, not in scope.
2. A maintainer adds the `factory` label. The issue text at that moment is what the agent reads.
3. One agent builds the change. A stop hook runs the project's `ready` check before a pull request can open.
4. CI runs `ready` again, a second reviewer reviews, and the gate decides: merge, or flag for a person.
5. Audits of merged changes decide which kinds of change may merge by themselves.

## What's in here (planned)

| Folder               | Contents                                                                             |
| -------------------- | ------------------------------------------------------------------------------------ |
| `.github/workflows/` | Reusable workflows, one per station                                                  |
| `skills/`            | Each station's know-how as an agent skill                                            |
| `templates/`         | Issue form, `factory.yaml`, `AGENTS.md` starter, review config, merge-policy presets |
| `hooks/`             | The stop hook that runs `ready` before a pull request                                |
| `prompts/`           | Planner, hidden-test writer, reviewer, scope judge                                   |
| `packages/cli/`      | `lightsout audit`, then `doctor` and `init`                                          |
| `docs/`              | The setup playbook                                                                   |

## Development

```bash
pnpm install
pnpm ready   # format, lint and tests
```

## Licence

[Apache-2.0](LICENSE).
