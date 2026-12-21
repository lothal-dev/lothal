import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_NEVER_AUTO,
  FactoryConfigError,
  isPreviewStatus,
  isTestFile,
  matchGlob,
  parseFactoryYaml,
  previewPages,
  previewState,
  protectedFiles,
  buildModel,
  modelFor,
  claudeBuildModel,
  type DeployCheck,
} from "./config.ts";
import {
  botRunAction,
  flagged,
  gateDecision,
  type GateInput,
  mergeChecks,
  prOwners,
} from "./gate-rules.ts";

const ok: GateInput = {
  isDraft: false,
  checks: [{ name: "ready", conclusion: "SUCCESS" }],
  requiredChecks: ["ready"],
  review: { verdict: "clean", findings: 0 },
  requireReviews: ["lothal"],
  files: ["packages/calc/src/sip.ts"],
  filesComplete: true,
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

  it("says why the review flagged it, not a count of every finding", () => {
    // fc-mono #68: one Done-when line unconfirmed and no findings read "flagged it (0 finding(s))".
    expect(flagged({ verdict: "flag", findings: 0, blocking: 0, unmet: 1 })).toBe(
      "The review flagged it: 1 Done-when line it couldn't find met.",
    );
    expect(flagged({ verdict: "flag", findings: 3, blocking: 2, unmet: 2 })).toBe(
      "The review flagged it: 2 findings, 2 Done-when lines it couldn't find met.",
    );
    expect(flagged({ verdict: "flag", findings: 1, blocking: 0, unmet: 0 })).toContain(
      "gate's own files",
    );
    // A review comment written before the counts existed.
    expect(flagged({ verdict: "flag", findings: 2 })).toBe("The review flagged it (2 finding(s)).");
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

  it("doesn't take informational checks as proof that CI ran", () => {
    const netlify = [
      { name: "Header rules - fc-mono", conclusion: "NEUTRAL" },
      { name: "Pages changed - fc-mono", conclusion: "SKIPPED" },
      { name: "netlify/fc-mono/deploy-preview", conclusion: "SUCCESS" },
    ];
    const d = gateDecision({ ...ok, checks: netlify });
    expect(d.pass).toBe(false);
    expect(d.reasons).toEqual(["Required check `ready` hasn't run."]);
  });

  it("needs every required check to succeed, not just to finish", () => {
    for (const conclusion of ["NEUTRAL", "SKIPPED", "FAILURE", "CANCELLED", ""]) {
      expect(gateDecision({ ...ok, checks: [{ name: "ready", conclusion }] }).pass).toBe(false);
    }
    const twice = [
      { name: "ready", conclusion: "SUCCESS" },
      { name: "ready", conclusion: "FAILURE" },
    ];
    expect(gateDecision({ ...ok, checks: twice }).pass).toBe(false);
  });

  it("finds a required check that a reusable workflow reports", () => {
    const checks = [{ name: "ci / ready", conclusion: "SUCCESS" }];
    expect(gateDecision({ ...ok, checks }).pass).toBe(true);
    expect(gateDecision({ ...ok, checks: [{ name: "already", conclusion: "SUCCESS" }] }).pass).toBe(
      false,
    );
  });

  it("never passes when factory.yaml names no required check", () => {
    const d = gateDecision({ ...ok, requiredChecks: [] });
    expect(d.pass).toBe(false);
    expect(d.reasons[0]).toContain("gate.required_checks");
  });

  it("never passes when it can't see the whole change", () => {
    expect(gateDecision({ ...ok, filesComplete: false }).pass).toBe(false);
  });

  it("never passes on a size limit that isn't a number", () => {
    expect(gateDecision({ ...ok, changedLines: 99999, maxChangedLines: NaN }).pass).toBe(false);
  });

  it("waits for a person when factory.yaml asks for a reviewer the gate can't check", () => {
    const d = gateDecision({ ...ok, requireReviews: ["coderabbit", "lothal"] });
    expect(d.pass).toBe(false);
    expect(d.reasons[0]).toContain("coderabbit");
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

  it("matches **/ at the root too", () => {
    expect(matchGlob("package.json", "**/package.json")).toBe(true);
    expect(matchGlob("apps/web/package.json", "**/package.json")).toBe(true);
    expect(matchGlob("xpackage.json", "**/package.json")).toBe(false);
    expect(matchGlob("migrations/001.sql", "**/migrations/**")).toBe(true);
    expect(matchGlob("supabase/migrations/001.sql", "**/migrations/**")).toBe(true);
  });

  it("treats a folder written without a glob as everything inside it", () => {
    expect(matchGlob("supabase/migrations/001.sql", "supabase/migrations")).toBe(true);
    expect(matchGlob(".github/workflows/ci.yml", ".github/")).toBe(true);
    expect(matchGlob("./src/a.ts".slice(2), "./src/**")).toBe(true);
    expect(matchGlob("supabase/migrations-old/001.sql", "supabase/migrations")).toBe(false);
  });
});

describe("the default protected list", () => {
  it("covers the files that decide whether the checks mean anything", () => {
    const files = [
      ".github/workflows/ci.yml",
      ".claude/settings.json",
      "apps/web/.claude/settings.json",
      "factory.yaml",
      "package.json",
      "apps/web/package.json",
      "pnpm-lock.yaml",
      "vite.config.ts",
      "apps/web/vite.config.ts",
      "tsconfig.json",
      "packages/calc/tsconfig.build.json",
      "AGENTS.md",
      "CLAUDE.md",
    ];
    expect(protectedFiles([...files, "packages/calc/src/emi.ts"], DEFAULT_NEVER_AUTO)).toEqual(
      files,
    );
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
  page_from: '^apps/web/src/routes/(?!home)([a-z0-9-]+)\\.tsx$'
`;

  it("reads the keys the factory needs", () => {
    expect(parseFactoryYaml(yaml)).toEqual({
      install: "pnpm install",
      ready: "pnpm ready",
      agent: "claude-code",
      label: "factory",
      autoBuild: "off",
      autoSplit: "off",
      reviewAgent: "claude-code",
      factoryWorkflow: "factory.yml",
      maxChangedLines: 300,
      maxFixRounds: undefined,
      maxBudgetUsd: undefined,
      maxMinutes: undefined,
      models: {},
      reviewFixRounds: 2,
      gateMode: "auto",
      neverAuto: [".github/**", "docs/**"],
      requiredChecks: [],
      requireReviews: ["coderabbit"],
      afterMerge: [],
      audit: { kinds: {}, sampleRate: 0.03 },
      preview: {
        url: "https://deploy-preview-{pr}--fc-mono.netlify.app",
        pages: ["/"],
        pageFrom: "^apps/web/src/routes/(?!home)([a-z0-9-]+)\\.tsx$",
        statusContext: undefined,
      },
    });
  });

  it("falls back to safe defaults", () => {
    const config = parseFactoryYaml("");
    expect(config.gateMode).toBe("observe");
    expect(config.neverAuto).toContain("factory.yaml");
    expect(config.maxChangedLines).toBe(200);
    expect(config.requireReviews).toEqual(["lothal"]);
    expect(config.preview).toBeUndefined();
  });

  it("reads the build limits, the label and the gate's checks", () => {
    const config = parseFactoryYaml(
      [
        "intake: { label: build-me }",
        "build: { max_fix_rounds: 0, max_cost_usd: 1.5, max_minutes: 10 }",
        "gate:",
        "  required_checks: [ready, 'ci / e2e']",
        "  after_merge: [deploy.yml]",
        "preview: { url: 'https://x/{pr}', status_context: netlify }",
      ].join("\n"),
    );
    expect(config.label).toBe("build-me");
    expect([config.maxFixRounds, config.maxBudgetUsd, config.maxMinutes]).toEqual([0, 1.5, 10]);
    expect(config.requiredChecks).toEqual(["ready", "ci / e2e"]);
    expect(config.afterMerge).toEqual(["deploy.yml"]);
    expect(config.preview?.statusContext).toBe("netlify");
  });

  it("reads every way YAML can write the protected list", () => {
    const want = [".github/**", "supabase/migrations/**"];
    const layouts = [
      'gate:\n  never_auto:\n    - ".github/**"\n    - supabase/migrations/**\n',
      // List items level with the key.
      'gate:\n  never_auto:\n  - ".github/**"\n  - supabase/migrations/**\n',
      // An inline list.
      'gate:\n  never_auto: [".github/**", "supabase/migrations/**"]\n',
      // Comments after an item and at the start of a line inside the section.
      'gate:\n# what a person must see\n  never_auto:\n    - ".github/**"  # workflows\n    - supabase/migrations/**\n',
    ];
    for (const layout of layouts) expect(parseFactoryYaml(layout).neverAuto).toEqual(want);
  });

  it("strips quotes from commands", () => {
    expect(parseFactoryYaml('project:\n  ready: "pnpm ready"\n').ready).toBe("pnpm ready");
  });

  it("refuses a file it can't read instead of guessing", () => {
    const bad = [
      "intake:\n  max_changed_lines: 3OO\n",
      "intake:\n  max_changed_lines: -5\n",
      "gate:\n  mode: enforce\n",
      "gate:\n  never_auto:\n",
      "gate:\n  never_auto: .github/**\n",
      "gate:\n  required_checks: ready\n",
      "gate: auto\n",
      "project:\n  ready:\n",
      "build:\n  max_minutes: lots\n",
      "preview:\n  url: https://x\n  page_from: '('\n",
      "gate: {mode: auto\n",
      "- just\n- a list\n",
    ];
    for (const text of bad) expect(() => parseFactoryYaml(text)).toThrow(FactoryConfigError);
  });

  it("says how to fix a regular expression written in double quotes", () => {
    const text = 'preview:\n  url: https://x\n  page_from: "^routes/([a-z]+)\\.tsx$"\n';
    expect(() => parseFactoryYaml(text)).toThrow("single quotes");
  });

  it("names every problem at once", () => {
    try {
      parseFactoryYaml("intake:\n  max_changed_lines: many\ngate:\n  mode: enforce\n");
      expect.unreachable();
    } catch (error) {
      expect((error as FactoryConfigError).problems).toHaveLength(2);
    }
  });
});

describe("isPreviewStatus", () => {
  it("knows Netlify's status without any setting, and follows the setting when there is one", () => {
    expect(isPreviewStatus("deploy/netlify")).toBe(true);
    expect(isPreviewStatus("netlify/fc-mono/deploy-preview")).toBe(true);
    expect(isPreviewStatus("ci/ready")).toBe(false);
    expect(isPreviewStatus("vercel", "vercel")).toBe(true);
    expect(isPreviewStatus("deploy/netlify", "vercel")).toBe(false);
  });
});

describe("previewState", () => {
  // What the Netlify GitHub app reported on fc-mono PRs #67 (built) and #68 (skipped).
  const netlify = (conclusion: string, title: string, status = "completed"): DeployCheck[] =>
    ["Redirect rules", "Header rules", "Pages changed"].map((name) => ({
      name,
      app: "netlify",
      status,
      conclusion: status === "completed" ? conclusion : null,
      title,
    }));
  const ci: DeployCheck = {
    name: "ready",
    app: "github-actions",
    status: "completed",
    conclusion: "success",
    title: null,
  };

  it("reads a commit status when the site reports one", () => {
    expect(previewState([{ context: "deploy/netlify", state: "success" }], [])).toBe("success");
    expect(previewState([{ context: "deploy/netlify", state: "pending" }], [])).toBe("pending");
    expect(previewState([{ context: "deploy/netlify", state: "error" }], [])).toBe("failure");
  });

  it("reads the Netlify app's check runs when there is no status", () => {
    expect(previewState([], [ci, ...netlify("neutral", "2 new files uploaded")], "netlify")).toBe(
      "success",
    );
    expect(previewState([], [ci, ...netlify("neutral", "No header rules processed")])).toBe(
      "success",
    );
    expect(previewState([], netlify("", "Deploy in progress", "in_progress"), "netlify")).toBe(
      "pending",
    );
    expect(previewState([], netlify("failure", "Deploy failed"), "netlify")).toBe("failure");
  });

  it("says skipped when Netlify canceled the build, and pending while nothing has reported", () => {
    expect(previewState([], [ci, ...netlify("neutral", "Deploy canceled")], "netlify")).toBe(
      "skipped",
    );
    expect(previewState([], [ci], "netlify")).toBe("pending");
    expect(previewState([], [ci])).toBe("pending");
  });

  it("matches a setting that names the whole status, and ignores other apps", () => {
    expect(previewState([], netlify("success", "ok"), "deploy/netlify")).toBe("success");
    expect(previewState([], netlify("success", "ok"), "vercel")).toBe("pending");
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

describe("mergeChecks", () => {
  it("finds CI started by workflow_dispatch that the PR rollup misses", () => {
    const merged = mergeChecks(
      [],
      [{ id: 1, name: "ready", status: "completed", conclusion: "success" }],
      [{ context: "deploy/netlify", state: "success" }],
    );
    expect(merged).toEqual([
      { name: "ready", conclusion: "SUCCESS" },
      { name: "deploy/netlify", conclusion: "SUCCESS" },
    ]);
  });
  it("lets the newest run of a check win", () => {
    const merged = mergeChecks(
      [{ name: "ready", conclusion: "FAILURE" }],
      [
        { id: 2, name: "ready", status: "in_progress", conclusion: null },
        { id: 1, name: "ready", status: "completed", conclusion: "failure" },
      ],
      [],
    );
    expect(merged).toEqual([{ name: "ready", conclusion: "PENDING" }]);
  });
});

describe("models", () => {
  it("reads models from factory.yaml and rejects unknown steps", () => {
    expect(parseFactoryYaml("models:\n  build: sonnet\n  triage: haiku\n").models).toEqual({
      build: "sonnet",
      triage: "haiku",
    });
    expect(() => parseFactoryYaml("models:\n  deploy: opus\n")).toThrow(/unknown step/);
  });
  const models = { build: "sonnet", retry: "opus", review: "sonnet", triage: "haiku" };
  it("builds with models.build by default", () => {
    expect(buildModel({ labels: [], retry: false, models })).toBe("sonnet");
  });
  it("uses models.retry after a failed build", () => {
    expect(buildModel({ labels: [], retry: true, models })).toBe("opus");
  });
  it("lets a model: label override the config", () => {
    expect(buildModel({ labels: ["factory", "model:opus"], retry: false, models })).toBe("opus");
  });
  it("lets the flag win over everything", () => {
    expect(buildModel({ flag: "haiku", labels: ["model:opus"], retry: true, models })).toBe(
      "haiku",
    );
  });
});

describe("people waiting", () => {
  it("holds a PR a person asked to change until they approve", () => {
    const base = {
      isDraft: false,
      checks: [{ name: "ready", conclusion: "SUCCESS" }],
      requiredChecks: ["ready"],
      review: { verdict: "clean" as const, findings: 0 },
      requireReviews: ["lothal"],
      files: ["a.ts"],
      filesComplete: true,
      changedLines: 10,
      maxChangedLines: 200,
      neverAuto: [],
    };
    expect(gateDecision({ ...base, peopleWaiting: [] }).pass).toBe(true);
    const held = gateDecision({ ...base, peopleWaiting: ["maya"] });
    expect(held.pass).toBe(false);
    expect(held.reasons.join(" ")).toMatch(/maya asked for changes/);
  });
});

describe("intake.auto_build", () => {
  it("defaults to off and accepts collaborators", () => {
    expect(parseFactoryYaml("").autoBuild).toBe("off");
    expect(parseFactoryYaml("intake:\n  auto_build: collaborators\n").autoBuild).toBe(
      "collaborators",
    );
    expect(() => parseFactoryYaml("intake:\n  auto_build: everyone\n")).toThrow();
  });
});

describe("a person's approval", () => {
  const base = {
    isDraft: false,
    checks: [{ name: "ready", conclusion: "SUCCESS" }],
    requiredChecks: ["ready"],
    review: { verdict: "clean" as const, findings: 0 },
    requireReviews: ["lothal"],
    files: ["docs/a.md"],
    filesComplete: true,
    changedLines: 500,
    maxChangedLines: 200,
    neverAuto: ["docs/**"],
    peopleWaiting: ["maya"],
  };
  it("covers protected files, size and the person's own request", () => {
    expect(gateDecision(base).reasons).toHaveLength(3);
    expect(gateDecision({ ...base, approvedBy: ["maya"] }).pass).toBe(true);
  });
  it("doesn't cover failing CI or a flagged review", () => {
    const failing = gateDecision({
      ...base,
      approvedBy: ["maya"],
      checks: [{ name: "ready", conclusion: "FAILURE" }],
    });
    expect(failing.pass).toBe(false);
    const flagged = gateDecision({
      ...base,
      approvedBy: ["maya"],
      review: { verdict: "flag", findings: 1 },
    });
    expect(flagged.pass).toBe(false);
  });
});

describe("botRunAction", () => {
  it("deletes a run waiting for approval, which GitHub shows as completed", () => {
    expect(botRunAction("completed", "action_required")).toBe("delete");
  });
  it("cancels a run that hasn't ended", () => {
    for (const status of ["queued", "waiting", "pending", "requested", "in_progress"])
      expect(botRunAction(status, null), status).toBe("cancel");
  });
  it("leaves a run that already ended", () => {
    for (const conclusion of ["success", "failure", "cancelled", "skipped"])
      expect(botRunAction("completed", conclusion), conclusion).toBe("leave");
  });
});

describe("review.agent and models per agent", () => {
  it("reads the reviewing tool, claude-code by default", () => {
    expect(parseFactoryYaml("").reviewAgent).toBe("claude-code");
    expect(parseFactoryYaml("review:\n  agent: copilot\n").reviewAgent).toBe("copilot");
    expect(() => parseFactoryYaml("review:\n  agent: codex\n")).toThrow(/review.agent/);
    expect(() => parseFactoryYaml("review:\n  model: x\n")).toThrow(/review.model/);
  });
  it("drops a Claude short name on a Copilot step", () => {
    expect(modelFor("copilot", "sonnet")).toBeUndefined();
    expect(modelFor("copilot", "gpt-5")).toBe("gpt-5");
    expect(modelFor("copilot", "claude-sonnet-4-5-20250929")).toBeUndefined();
    expect(modelFor("copilot", "sonnet[1m]")).toBeUndefined();
    expect(modelFor("copilot", "claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
    expect(modelFor("claude-code", "sonnet")).toBe("sonnet");
    expect(modelFor("copilot", undefined)).toBeUndefined();
  });
  it("gives fix rounds and @lothal answers, on Claude Code, no Copilot model", () => {
    const models = { build: "gpt-5" };
    expect(claudeBuildModel({ agent: "copilot", models }, "gpt-5")).toBeUndefined();
    expect(claudeBuildModel({ agent: "claude-code", models: { build: "opus" } })).toBe("opus");
    expect(claudeBuildModel({ agent: "claude-code", models: { build: "opus" } }, "sonnet")).toBe(
      "sonnet",
    );
  });
});

describe("prOwners", () => {
  it("keeps people and drops bots and repeats", () => {
    expect(
      prOwners([
        { login: "sam" },
        { login: "github-actions[bot]" },
        { login: "Copilot" },
        { login: "sam" },
        { login: "dana" },
      ]),
    ).toEqual(["sam", "dana"]);
    expect(prOwners([])).toEqual([]);
  });
});
