import { describe, expect, it } from "vite-plus/test";
import { tokenShape } from "./doctor.ts";
import { noChangeReason } from "./run-local.ts";
import { agentEnv } from "./shared.ts";

describe("agentEnv", () => {
  const runner = {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "acme/app",
    GH_TOKEN: "ghs_x",
    GITHUB_TOKEN: "ghs_x",
    LIGHTSOUT_CLAUDE_TOKEN: "sk-x",
    ACTIONS_RUNTIME_TOKEN: "x",
    ACTIONS_CACHE_URL: "https://x",
    NPM_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    AWS_ACCESS_KEY_ID: "x",
    STRIPE_API_KEY: "x",
    DB_PASSWORD: "x",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    ANTHROPIC_API_KEY: "sk-ant",
  };

  it("keeps the runner's GitHub token and other secrets away from the agent", () => {
    const env = agentEnv({ LIGHTSOUT_READY_CMD: "pnpm ready" }, runner);
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "LIGHTSOUT_CLAUDE_TOKEN",
      "ACTIONS_RUNTIME_TOKEN",
      "ACTIONS_CACHE_URL",
      "NPM_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_ACCESS_KEY_ID",
      "STRIPE_API_KEY",
      "DB_PASSWORD",
      "SSH_AUTH_SOCK",
    ]) {
      expect(env[name], name).toBeUndefined();
    }
  });

  it("passes on what a build needs, and the Claude login", () => {
    const env = agentEnv({ LIGHTSOUT_READY_CMD: "pnpm ready" }, runner);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/runner");
    expect(env.GITHUB_REPOSITORY).toBe("acme/app");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant");
    expect(env.LIGHTSOUT_READY_CMD).toBe("pnpm ready");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });
});

describe("noChangeReason", () => {
  it("names a rejected token", () => {
    expect(
      noChangeReason({
        isError: true,
        result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
      }),
    ).toMatch(/rejected the token/);
  });
  it("names a usage limit", () => {
    expect(noChangeReason({ isError: true, result: "Claude usage limit reached" })).toMatch(
      /usage limit/,
    );
  });
  it("keeps the plain message when the builder didn't fail", () => {
    expect(noChangeReason({ isError: false })).toBe("The builder made no changes.");
  });
});

describe("tokenShape", () => {
  it("never includes the token", () => {
    const token = "sk-ant-oat01-" + "x".repeat(95);
    expect(tokenShape(token)).not.toContain("xxxx");
    expect(tokenShape(token)).toMatch(
      /subscription token, |subscription token \(claude setup-token\), 108 characters/,
    );
  });
  it("rejects something that isn't a Claude token", () => {
    expect(() => tokenShape("hello")).toThrow(/doesn't look like a Claude token/);
  });
  it("spots a cut-off token", () => {
    expect(() => tokenShape("sk-ant-oat01-abc")).toThrow(/cut off/);
  });
});

import { isReadOnlyGh, isTransient } from "./shared.ts";

describe("gh retries", () => {
  it("retries only calls that read", () => {
    expect(isReadOnlyGh(["api", "repos/a/b/issues/1/comments"])).toBe(true);
    expect(isReadOnlyGh(["api", "-X", "PUT", "repos/a/b"])).toBe(false);
    expect(isReadOnlyGh(["pr", "view", "3"])).toBe(true);
    expect(isReadOnlyGh(["pr", "merge", "3"])).toBe(false);
    expect(isReadOnlyGh(["pr", "comment", "3"])).toBe(false);
  });
  it("treats outages as transient and real errors as not", () => {
    expect(
      isTransient("gh: No server is currently available to service your request. (HTTP 503)"),
    ).toBe(true);
    expect(isTransient("HTTP 404: Not Found")).toBe(false);
    expect(isTransient("GraphQL: Could not resolve to a PullRequest")).toBe(false);
  });
});
