import { describe, expect, it } from "vite-plus/test";
import { isTestFile, matchGlob, parseFactoryYaml, previewPages } from "./config.ts";
import { gateDecision, type GateInput } from "./gate-rules.ts";

const ok: GateInput = {
  isDraft: false,
  checks: [{ name: "ready", conclusion: "SUCCESS" }],
  review: { verdict: "clean", findings: 0 },
  files: ["packages/calc/src/sip.ts"],
  changedLines: 120,
  maxChangedLines: 300,
  neverAuto: [".github/**", "docs/**", "package.json"],
};

describe("gateDecision", () => {
  it("passes a clean, small, reviewed PR with green CI", () => {
    expect(gateDecision(ok)).toEqual({ pass: true, reasons: [] });
  });

  it("gives a reason for each failed rule", () => {
    const d = gateDecision({
      ...ok,
      isDraft: true,
      checks: [{ name: "ready", conclusion: "FAILURE" }],
      review: { verdict: "flag", findings: 2 },
      files: ["docs/PRD.md", "apps/web/package.json"],
      changedLines: 400,
    });
    expect(d.pass).toBe(false);
    expect(d.reasons).toHaveLength(5);
  });

  it("accepts neutral and skipped checks, such as Netlify's informational ones", () => {
    const checks = [
      { name: "ready", conclusion: "SUCCESS" },
      { name: "Header rules - fc-mono", conclusion: "NEUTRAL" },
      { name: "Pages changed - fc-mono", conclusion: "SKIPPED" },
    ];
    expect(gateDecision({ ...ok, checks }).pass).toBe(true);
  });

  it("waits for CI and for a review", () => {
    expect(gateDecision({ ...ok, checks: [] }).pass).toBe(false);
    expect(gateDecision({ ...ok, checks: [{ name: "ready", conclusion: "" }] }).pass).toBe(false);
    expect(gateDecision({ ...ok, review: undefined }).pass).toBe(false);
  });

  it("only protects package.json at the root when the glob says so", () => {
    expect(gateDecision({ ...ok, files: ["apps/web/package.json"] }).pass).toBe(true);
    expect(gateDecision({ ...ok, files: ["package.json"] }).pass).toBe(false);
  });
});

describe("isTestFile", () => {
  it("knows test files", () => {
    expect(isTestFile("packages/calc/src/sip.test.ts")).toBe(true);
    expect(isTestFile("apps/web/tests/home.spec.tsx")).toBe(true);
    expect(isTestFile("packages/calc/src/sip.ts")).toBe(false);
    expect(isTestFile("apps/web/src/routes/contest.tsx")).toBe(false);
  });
});

describe("matchGlob", () => {
  it("matches ** across folders and * within one", () => {
    expect(matchGlob(".github/workflows/ci.yml", ".github/**")).toBe(true);
    expect(matchGlob("apps/web/src/components/Card.tsx", "apps/web/src/components/**")).toBe(true);
    expect(matchGlob("apps/web/src/routes/sip.tsx", "apps/web/src/*.tsx")).toBe(false);
    expect(matchGlob("apps/web/src/router.tsx", "apps/web/src/*.tsx")).toBe(true);
    expect(matchGlob("factory.yaml", "factory.yaml")).toBe(true);
  });
});

describe("parseFactoryYaml", () => {
  const yaml = `project:
  install: pnpm install
  ready: pnpm ready # the check

intake:
  max_changed_lines: 300

build:
  review_fix_rounds: 2

gate:
  mode: auto
  never_auto:
    - ".github/**"
    - "docs/**"
  require_reviews:
    - coderabbit

preview:
  url: https://deploy-preview-{pr}--fc-mono.netlify.app
  pages:
    - "/"
  page_from: "^apps/web/src/routes/(?!home)([a-z0-9-]+)\\.tsx$"
`;

  it("reads the keys the factory needs", () => {
    expect(parseFactoryYaml(yaml)).toEqual({
      install: "pnpm install",
      ready: "pnpm ready",
      maxChangedLines: 300,
      reviewFixRounds: 2,
      gateMode: "auto",
      neverAuto: [".github/**", "docs/**"],
      preview: {
        url: "https://deploy-preview-{pr}--fc-mono.netlify.app",
        pages: ["/"],
        pageFrom: "^apps/web/src/routes/(?!home)([a-z0-9-]+)\\.tsx$",
      },
    });
  });

  it("falls back to safe defaults", () => {
    const config = parseFactoryYaml("");
    expect(config.gateMode).toBe("observe");
    expect(config.neverAuto).toContain("factory.yaml");
    expect(config.maxChangedLines).toBe(200);
  });
});

describe("previewPages", () => {
  it("adds a page for each changed route file", () => {
    const re = "^apps/web/src/routes/(?!home)([a-z0-9-]+)\\.tsx$";
    expect(
      previewPages(
        ["apps/web/src/routes/ppf.tsx", "apps/web/src/routes/home.tsx", "packages/calc/src/ppf.ts"],
        ["/"],
        re,
      ),
    ).toEqual(["/", "/ppf"]);
  });
});
