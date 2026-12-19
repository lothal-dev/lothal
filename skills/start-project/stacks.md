# Suggested stacks, for when the person leaves the choice to you

**The person picks the stack.** Use this list only when they say "you choose" or have no
preference, and even then they can change any part. When they name a stack, scaffold that one with
its own official tool, whether it's listed here or not.

Each row names the stack's **own scaffolder**: lightsout doesn't generate projects, it runs the
official tool and then adds the factory around it. These are stacks agents handle well: typed,
popular (lots of examples to learn from), fast tests, and one command to boot.

"Factory builds it" says whether lightsout's GitHub Actions workflow can build it today. It sets up
Node only until issue #24 (other toolchains) lands, so other stacks can be scaffolded and used
locally, but the factory can't build their issues in Actions yet.

**Vite+ for the suggestions it covers.** When suggesting one of these stacks, scaffold with [Vite+](https://viteplus.dev) (`vp create`):
it hands off to the official scaffolder (create-vue, create-vite, create-nuxt, create-next-app) and
adds one toolchain for format, lint, type checks and tests (`vp check`, `vp test`), which is also
what lightsout itself uses. Use `vp` if it's installed, otherwise `pnpm dlx vite-plus`. Always pass
`--no-interactive --package-manager <their choice, or pnpm> --no-git --no-agent` (this skill writes `AGENTS.md`
itself), plus `--directory <dir>`.

| Platform       | Stack                     | Scaffold with                                    | Factory builds it         | Pick when                                                                   |
| -------------- | ------------------------- | ------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------- |
| Web app        | Vue 3 + Vite + TypeScript | `vp create vue -- --typescript --router`         | Yes                       | A web app with a team that likes Vue; the default for web apps              |
| Web app        | React + Vite + TypeScript | `vp create vite -- --template react-ts`          | Yes                       | A web app where React is preferred or needed for a library                  |
| Full-stack web | Nuxt                      | `vp create nuxt`                                 | Yes                       | Pages rendered on the server, or an app and its API in one project, in Vue  |
| Full-stack web | Next.js                   | `vp create next-app -- --typescript --app`       | Yes                       | The same, in React                                                          |
| Library        | TypeScript package        | `vp create vite:library`                         | Yes                       | A package others install                                                    |
| Several apps   | Vite+ monorepo            | `vp create vite:monorepo`                        | Yes                       | An app plus shared packages, or several apps in one repo                    |
| Content site   | Astro                     | `pnpm create astro@latest <dir>`                 | Yes                       | Mostly content: docs, marketing pages, a blog                               |
| API only       | Hono + TypeScript         | `pnpm create hono@latest <dir>`                  | Yes                       | A small HTTP API in TypeScript                                              |
| Mobile         | Expo (React Native)       | `pnpm dlx create-expo-app@latest <dir>`          | Yes, but no device checks | Phone apps; the reviewer can't run it on a device, so keep UI changes small |
| CLI            | TypeScript CLI            | `vp create vite:library`, then add a `bin` entry | Yes                       | A command-line tool                                                         |
| API only       | FastAPI + uv + pytest     | `uv init <dir>` then `uv add fastapi`            | Not yet (#24)             | A Python API; build locally until #24                                       |

The options after `--` go to the underlying scaffolder and change between versions: check them with
`--help` before relying on them.

## For every suggested stack

- **Package manager:** the person's choice; pnpm when they have none, with `packageManager` set in
  `package.json`.
- **Add a `ready` script** that runs everything that can fail without anyone noticing: format check,
  lint, type check, tests and build. It's what the factory runs before a PR opens and in CI. With
  Vite+ that's `vp check && vp test && vp build`. Otherwise use what the scaffolder set up (its test
  runner, its linter) rather than adding a second one.
- **One smoke test** that fails if the app doesn't start or the home page doesn't render.
- **Boot with one command** (`pnpm dev`), with any sample data it needs.

## Before running a scaffolder

Scaffolders change their flags. Run the command with `--help` first, and use the flags it lists to
answer its questions up front (TypeScript, the router, ESLint, no git init, no install if it
offers that), so it runs without stopping to ask. Run it in an empty folder, or in a temporary one
and move the files in, and never over files that already exist.
