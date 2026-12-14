import { describe, expect, it } from "vite-plus/test";
import { guessCommands } from "./init.ts";

describe("guessCommands", () => {
  it("uses pnpm and the ready script when there is one", () => {
    expect(guessCommands(["pnpm-lock.yaml"], { ready: "x", test: "y" })).toEqual({
      install: "pnpm install",
      ready: "pnpm ready",
    });
  });
  it("falls back to npm ci and npm run test", () => {
    expect(guessCommands([], { test: "vitest" })).toEqual({
      install: "npm ci",
      ready: "npm run test",
    });
  });
  it("uses build when there is no test script", () => {
    expect(guessCommands(["yarn.lock"], {})).toEqual({
      install: "yarn install",
      ready: "yarn build",
    });
  });
});
