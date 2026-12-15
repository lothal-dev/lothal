// Rules for the PreToolUse guard: what the builder may not do, and what to do instead.
// Pure, so it can be tested without Claude Code.
import { isAbsolute, relative } from "node:path";

const PROTECTED = [
  [/^\.github\//, "CI and workflow files"],
  [/^\.claude\//, "Claude Code settings"],
  [/^factory\.yaml$/, "the factory's own config"],
  [/^\.lightsout-kit\//, "the lightsout kit"],
];
// The builder may leave a question or notes for the runner.
const LIGHTSOUT_ALLOWED = /^\.lightsout\/(question|notes)\.md$/;

const COMMANDS = [
  [
    /\b(pnpm|npm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b/,
    "Long-running servers never exit and use up the job's time. Run the build and the ready check instead.",
  ],
  [
    /(^|\s)(vite|next|nuxt|astro)(\s+dev)?\s*($|&&|;|\|)/,
    "Long-running servers never exit and use up the job's time. Run the build and the ready check instead.",
  ],
  [/--watch\b|\s-w(\s|$)/, "Watch mode never exits. Run the command once."],
  [/--no-verify\b/, "Don't skip checks. Fix what they report."],
  [
    /\bgit\s+(push|commit|reset|rebase|checkout\s+--|clean|remote|config)\b/,
    "The runner handles git. Leave your changes in the working tree.",
  ],
  [/\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\.\.)(\s|\/|$)/, "Don't delete outside the project."],
  [/\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/, "Don't run scripts from the internet."],
  [
    /child_process|execSync|spawnSync/,
    "Don't start other programs from node -e. Use the project's own scripts.",
  ],
];

/** The reason a tool call is blocked, or undefined when it may run. */
export function blockReason(tool, input, cwd) {
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const target = input?.file_path ?? input?.notebook_path ?? "";
    if (!target) return undefined;
    const rel = (isAbsolute(target) ? relative(cwd, target) : target).replaceAll("\\", "/");
    if (rel.startsWith(".."))
      return `${target} is outside the project. Only change files in the project.`;
    if (rel.startsWith(".lightsout/") && !LIGHTSOUT_ALLOWED.test(rel))
      return "Only .lightsout/question.md and .lightsout/notes.md may be written there.";
    for (const [re, what] of PROTECTED) {
      if (re.test(rel))
        return `${rel} is ${what}, which the factory doesn't change. Leave it, and say in your final message what change it needs.`;
    }
    return undefined;
  }
  if (tool === "Bash") {
    const command = String(input?.command ?? "");
    for (const [re, why] of COMMANDS) if (re.test(command)) return why;
  }
  return undefined;
}
