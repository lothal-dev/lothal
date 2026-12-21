import { describe, expect, it } from "vite-plus/test";
import {
  COPILOT_DENIED,
  copilotArgs,
  copilotEnv,
  copilotToken,
  fixLoop,
  readyEnv,
} from "./builder.ts";
import { FactoryConfigError, parseFactoryYaml } from "./config.ts";
import { copilotTokenShape } from "./doctor.ts";
import { noChangeReason } from "./run-local.ts";

describe("build.agent", () => {
  it("defaults to Claude Code and accepts copilot", () => {
    expect(parseFactoryYaml("").agent).toBe("claude-code");
    expect(parseFactoryYaml("build:\n  agent: claude-code\n").agent).toBe("claude-code");
    expect(parseFactoryYaml("build:\n  agent: copilot\n").agent).toBe("copilot");
  });

  it("names the allowed agents for anything else", () => {
    for (const value of ["codex", "Copilot", "", "1"]) {
      try {
        parseFactoryYaml(`build:\n  agent: ${JSON.stringify(value)}\n`);
        expect.unreachable(value);
      } catch (error) {
        expect(error).toBeInstanceOf(FactoryConfigError);
        expect((error as FactoryConfigError).problems[0]).toContain(
          'build.agent: must be "claude-code" or "copilot"',
        );
      }
    }
  });
});

describe("copilot command line and environment", () => {
  it("passes the task with -p and denies git writes, gh and downloads", () => {
    const args = copilotArgs("Build issue #3");
    expect(args.slice(0, 2)).toEqual(["-p", "Build issue #3"]);
    expect(args).toContain("--allow-all-tools");
    for (const tool of COPILOT_DENIED) expect(args).toContain(tool);
    expect(COPILOT_DENIED).toContain("shell(git push)");
    expect(COPILOT_DENIED).toContain("shell(gh)");
    expect(() => copilotArgs("x".repeat(100_001))).toThrow(/too long/);
  });

  it("gives the session only the Copilot token", () => {
    const runner = {
      PATH: "/usr/bin",
      HOME: "/home/runner",
      GH_TOKEN: "ghs_x",
      GITHUB_TOKEN: "ghs_x",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat",
      ANTHROPIC_API_KEY: "sk-ant-api",
      LOTHAL_CLAUDE_TOKEN: "sk-ant-oat",
      LOTHAL_COPILOT_TOKEN: "github_pat_x",
      NPM_TOKEN: "x",
    };
    const env = copilotEnv(copilotToken(runner), runner);
    expect(env.COPILOT_GITHUB_TOKEN).toBe("github_pat_x");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    // No gh login to fall back on.
    expect(env.GH_CONFIG_DIR).toMatch(/lothal-gh-/);
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "LOTHAL_CLAUDE_TOKEN",
      "LOTHAL_COPILOT_TOKEN",
      "NPM_TOKEN",
    ]) {
      expect(env[name], name).toBeUndefined();
    }
  });

  it("removes line breaks from a pasted token", () => {
    expect(copilotToken({ LOTHAL_COPILOT_TOKEN: " github_pat_\nab c\n" })).toBe("github_pat_abc");
  });

  it("runs the ready check between sessions without secrets", () => {
    const env = readyEnv({
      PATH: "/usr/bin",
      GH_TOKEN: "ghs_x",
      LOTHAL_CLAUDE_TOKEN: "sk-ant-oat",
      LOTHAL_COPILOT_TOKEN: "github_pat_x",
      COPILOT_GITHUB_TOKEN: "github_pat_x",
    });
    expect(env).toEqual({ PATH: "/usr/bin", GIT_TERMINAL_PROMPT: "0" });
  });

  it("measures the prompt in bytes, as the argument limit does", () => {
    expect(() => copilotArgs("é".repeat(60_000))).toThrow(/too long/);
  });
});

describe("fixLoop", () => {
  function setup(
    results: boolean[],
    opts: { error?: boolean[]; maxFixRounds?: number; clock?: number[] } = {},
  ) {
    const prompts: string[] = [];
    const minutes: number[] = [];
    const times = [...(opts.clock ?? [])];
    let checks = 0;
    const outcome = fixLoop({
      prompt: "TASK",
      ready: "pnpm ready",
      maxFixRounds: opts.maxFixRounds ?? 2,
      deadline: 30 * 60000,
      now: () => times.shift() ?? 0,
      session: (prompt, left) => {
        prompts.push(prompt);
        minutes.push(left);
        return { isError: opts.error?.[prompts.length - 1] ?? false };
      },
      check: () => ({ ok: results[checks++] ?? false, output: `failure ${checks}` }),
      asked: () => false,
    });
    return { ...outcome, prompts, minutes, checks };
  }

  it("stops when ready passes the first time", () => {
    const r = setup([true]);
    expect(r).toMatchObject({ readyOk: true, rounds: 0, checks: 1 });
    expect(r.prompts).toEqual(["TASK"]);
  });

  it("sends the builder back with the failure and the task", () => {
    const r = setup([false, true]);
    expect(r).toMatchObject({ readyOk: true, rounds: 1 });
    expect(r.prompts[1]).toContain("fix round 1 of 2");
    expect(r.prompts[1]).toContain("failure 1");
    expect(r.prompts[1]).toContain("TASK");
  });

  it("gives up after max_fix_rounds", () => {
    expect(setup([false, false, false, false])).toMatchObject({
      readyOk: false,
      rounds: 2,
      checks: 3,
    });
    expect(setup([false], { maxFixRounds: 0 })).toMatchObject({ readyOk: false, rounds: 0 });
  });

  it("doesn't spend fix rounds on an agent error", () => {
    const r = setup([false], { error: [true] });
    expect(r.readyOk).toBeUndefined();
    expect(r.checks).toBe(0);
    expect(r.prompts).toHaveLength(1);
  });

  it("shares one deadline across the rounds", () => {
    // Starts at 0, the first ready fails at minute 29.5: under a minute left, so no new round.
    const r = setup([false, true], { clock: [0, 29.5 * 60000] });
    expect(r).toMatchObject({ readyOk: false, rounds: 0 });
    const later = setup([false, true], { clock: [0, 20 * 60000, 20 * 60000] });
    expect(later.minutes).toEqual([30, 10]);
  });
});

describe("Copilot messages", () => {
  it("tells a rejected Copilot token apart from a Claude one", () => {
    const said = noChangeReason({ isError: true, result: "401 Unauthorized" }, "copilot");
    expect(said).toContain("COPILOT_GITHUB_TOKEN");
    expect(said).not.toContain("claude setup-token");
    expect(noChangeReason({ isError: true, result: "rate limit" }, "copilot")).toMatch(
      /^Copilot's/,
    );
  });

  it("describes a token without showing it, and refuses classic tokens", () => {
    expect(copilotTokenShape(`github_pat_${"a".repeat(82)}`)).toBe(
      "fine-grained token, 93 characters",
    );
    expect(() => copilotTokenShape("ghp_abc")).toThrow(/classic/);
    expect(() => copilotTokenShape("sk-ant-oat")).toThrow(/doesn't look like/);
  });
});

describe("copilotArgs for a review", () => {
  it("is read-only and passes the model", () => {
    const args = copilotArgs("task", { model: "gpt-5", readOnly: true });
    for (const tool of ["write", "shell", "github-mcp-server"])
      expect(args.join(" ")).toContain(`--deny-tool ${tool}`);
    expect(args.join(" ")).toContain("--model gpt-5");
    // The PR's AGENTS.md, CLAUDE.md or GEMINI.md mustn't brief its reviewer.
    expect(args).toContain("--no-custom-instructions");
    expect(args).toContain("-s");
    expect(copilotArgs("task")).not.toContain("--no-custom-instructions");
  });
  it("builds with the build deny list and no model by default", () => {
    const args = copilotArgs("task");
    expect(args).toContain("shell(git push)");
    expect(args).not.toContain("--model");
  });
});
