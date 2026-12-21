// factory.yaml, read with a YAML parser and then checked. A file the factory can't read is an
// error, never a silent default: the gate must not decide on settings it guessed.
import { parse } from "yaml";

export interface Models {
  triage?: string;
  build?: string;
  review?: string;
  /** For a build after a failed one. */
  retry?: string;
}

/** The agent that builds: Claude Code, or GitHub Copilot CLI on the user's own Copilot plan. */
export type BuildAgent = "claude-code" | "copilot";
export const BUILD_AGENTS: BuildAgent[] = ["claude-code", "copilot"];

/** Claude Code's short model names, which Copilot CLI doesn't know: it names models in full. */
export const CLAUDE_ALIASES = ["haiku", "sonnet", "opus", "default", "opusplan"];

/**
 * The model to give an agent for a step. A name only Claude Code uses, set for a Copilot step (for
 * example models.review: sonnet left over from claude-code, sonnet[1m], or a dated ID like
 * claude-sonnet-4-5-20250929), is dropped, so Copilot uses its default.
 */
export function modelFor(agent: BuildAgent, model: string | undefined): string | undefined {
  if (!model) return undefined;
  const claudeOnly =
    CLAUDE_ALIASES.includes(model) || /\[[^\]]*\]$/.test(model) || /-\d{8}$/.test(model);
  return agent === "copilot" && claudeOnly ? undefined : model;
}

/**
 * The model for a fix round or an answer to an @lothal comment, which always run on Claude Code.
 * `flag` (a --model given for the build) and models.build count only when Claude Code builds too:
 * when Copilot builds they name a Copilot model, so Claude Code uses its default.
 */
export function claudeBuildModel(
  config: { agent: BuildAgent; models: Models },
  flag?: string,
): string | undefined {
  return config.agent === "claude-code" ? (flag ?? config.models.build) : undefined;
}

export interface FactoryConfig {
  /**
   * "collaborators": when triage finds an issue from someone with write access ready, it adds the
   * approval label and starts the factory. "off": a person adds the label.
   */
  autoBuild: "off" | "collaborators";
  /**
   * "collaborators": when triage finds an issue from someone with write access too big, it splits
   * it into sub-issues itself. "off": it splits only when someone who can push replies "split it".
   */
  autoSplit: "off" | "collaborators";
  /** The project's factory workflow file, started by triage when auto_build is on. */
  factoryWorkflow: string;
  install: string;
  ready: string;
  /** build.agent: the tool that builds. */
  agent: BuildAgent;
  /**
   * review.agent: the tool that reviews. A different one from the builder doesn't share its blind
   * spots. Fixes and answers to comments stay on Claude Code.
   */
  reviewAgent: BuildAgent;
  /** The label that approves a build. */
  label: string;
  maxChangedLines: number;
  /** Times a failed ready check sends the builder back. */
  maxFixRounds?: number;
  maxBudgetUsd?: number;
  maxMinutes?: number;
  /** Rounds where the builder answers the reviewer's findings before the gate decides. */
  reviewFixRounds: number;
  gateMode: "observe" | "auto";
  neverAuto: string[];
  /** CI checks that must report success before the gate passes a PR. */
  requiredChecks: string[];
  /** Reviewers that must finish before a merge. The gate can only check "lothal" so far. */
  requireReviews: string[];
  /** Workflows to start on the default branch after the gate merges from GitHub Actions. */
  afterMerge: string[];
  /** The model for each step; unset means Claude Code's default for the account. */
  models: Models;
  audit: {
    /** Coarse kinds of change, each a list of path globs. A file matching none is "other". */
    kinds: Record<string, string[]>;
    /** Share of merges audited once a kind has earned auto-merge. */
    sampleRate: number;
  };
  /** Deploy preview for a PR: URL with {pr}, pages always captured, and a regex that maps a changed file to a page. */
  preview?: {
    url: string;
    pages: string[];
    pageFrom?: string;
    /** Part of the name of the commit status the deploy preview reports, such as "netlify". */
    statusContext?: string;
  };
}

/** Files that decide whether the checks mean anything: a change to them always waits for a person. */
export const DEFAULT_NEVER_AUTO = [
  ".github/**",
  "**/.claude/**",
  "factory.yaml",
  "**/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "**/vite.config.*",
  "**/tsconfig*.json",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/GEMINI.md",
];

export class FactoryConfigError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`factory.yaml can't be used: ${problems.join("; ")}`);
    this.name = "FactoryConfigError";
    this.problems = problems;
  }
}

type Section = Record<string, unknown>;

function isMap(value: unknown): value is Section {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseFactoryYaml(text: string): FactoryConfig {
  let doc: unknown;
  try {
    doc = parse(text) ?? {};
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    const hint = /escape sequence/.test(message)
      ? ". Write a regular expression in single quotes"
      : "";
    throw new FactoryConfigError([`it isn't valid YAML (${message})${hint}`]);
  }
  if (!isMap(doc))
    throw new FactoryConfigError(["the top level must be sections such as project: and gate:"]);

  const problems: string[] = [];
  const section = (name: string): Section => {
    const value = doc[name];
    if (value === undefined) return {};
    if (isMap(value)) return value;
    problems.push(`${name}: must be a section with keys under it`);
    return {};
  };
  /** A key that is written must have a value of the right kind; a key that is absent takes the default. */
  function read<T>(
    name: string,
    values: Section,
    key: string,
    fallback: T,
    kind: string,
    accept: (value: unknown) => boolean,
  ): T {
    if (!(key in values)) return fallback;
    const value = values[key];
    if (accept(value)) return value as T;
    problems.push(`${name}.${key}: must be ${kind}, got ${JSON.stringify(value)}`);
    return fallback;
  }
  const isText = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const isList = (v: unknown) => Array.isArray(v) && v.every(isText);
  const whole = (min: number) => (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= min;
  const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;

  const project = section("project");
  const intake = section("intake");
  const build = section("build");
  const gate = section("gate");
  const preview = section("preview");
  const audit = section("audit");
  const review = section("review");

  const mode = read("gate", gate, "mode", "observe", '"observe" or "auto"', (v) =>
    ["observe", "auto"].includes(v as string),
  );
  const pageFrom = read<string | undefined>(
    "preview",
    preview,
    "page_from",
    undefined,
    "a regular expression",
    (v) => {
      if (!isText(v)) return false;
      try {
        new RegExp(v as string);
        return true;
      } catch {
        return false;
      }
    },
  );
  const config: FactoryConfig = {
    install: read("project", project, "install", "pnpm install", "a command", isText),
    ready: read("project", project, "ready", "pnpm ready", "a command", isText),
    agent: read("build", build, "agent", "claude-code", '"claude-code" or "copilot"', (v) =>
      BUILD_AGENTS.includes(v as BuildAgent),
    ),
    reviewAgent: read("review", review, "agent", "claude-code", '"claude-code" or "copilot"', (v) =>
      BUILD_AGENTS.includes(v as BuildAgent),
    ),
    label: read("intake", intake, "label", "factory", "a label name", isText),
    autoBuild: read("intake", intake, "auto_build", "off", '"off" or "collaborators"', (v) =>
      ["off", "collaborators"].includes(v as string),
    ) as "off" | "collaborators",
    autoSplit: read("intake", intake, "auto_split", "off", '"off" or "collaborators"', (v) =>
      ["off", "collaborators"].includes(v as string),
    ) as "off" | "collaborators",
    factoryWorkflow: read(
      "intake",
      intake,
      "workflow",
      "factory.yml",
      "a workflow file name",
      isText,
    ),
    maxChangedLines: read(
      "intake",
      intake,
      "max_changed_lines",
      200,
      "a whole number of 1 or more",
      whole(1),
    ),
    maxFixRounds: read<number | undefined>(
      "build",
      build,
      "max_fix_rounds",
      undefined,
      "a whole number of 0 or more",
      whole(0),
    ),
    maxBudgetUsd: read<number | undefined>(
      "build",
      build,
      "max_cost_usd",
      undefined,
      "a number above 0",
      positive,
    ),
    maxMinutes: read<number | undefined>(
      "build",
      build,
      "max_minutes",
      undefined,
      "a whole number of 1 or more",
      whole(1),
    ),
    reviewFixRounds: read(
      "build",
      build,
      "review_fix_rounds",
      1,
      "a whole number of 0 or more",
      whole(0),
    ),
    gateMode: mode as FactoryConfig["gateMode"],
    neverAuto: read("gate", gate, "never_auto", DEFAULT_NEVER_AUTO, "a list of paths", isList),
    requiredChecks: read("gate", gate, "required_checks", [], "a list of check names", isList),
    requireReviews: read(
      "gate",
      gate,
      "require_reviews",
      ["lothal"],
      "a list of reviewers",
      isList,
    ),
    afterMerge: read("gate", gate, "after_merge", [], "a list of workflow files", isList),
    models: {},
    audit: {
      kinds: {},
      sampleRate: read(
        "audit",
        audit,
        "sample_rate",
        0.03,
        "a share between 0 and 1, such as 0.03",
        (v) => typeof v === "number" && v > 0 && v <= 1,
      ),
    },
  };
  const kinds = audit.kinds;
  if (kinds !== undefined && !isMap(kinds))
    problems.push("audit.kinds: must be kinds of change, each with a list of paths");
  else
    for (const [name, paths] of Object.entries(kinds ?? {})) {
      if (isList(paths)) config.audit.kinds[name] = paths as string[];
      else
        problems.push(`audit.kinds.${name}: must be a list of paths, got ${JSON.stringify(paths)}`);
    }
  const models = section("models");
  for (const step of ["triage", "build", "review", "retry"] as const) {
    const value = read<string | undefined>(
      "models",
      models,
      step,
      undefined,
      "a model name",
      isText,
    );
    if (value) config.models[step] = value;
  }
  for (const key of Object.keys(models)) {
    if (!["triage", "build", "review", "retry"].includes(key)) {
      problems.push(`models.${key}: unknown step (use triage, build, review or retry)`);
    }
  }
  for (const key of Object.keys(review))
    if (key !== "agent") problems.push(`review.${key}: unknown key (only agent)`);
  if ("url" in preview) {
    config.preview = {
      url: read("preview", preview, "url", "", "a URL", isText),
      pages: read("preview", preview, "pages", ["/"], "a list of pages", isList),
      pageFrom,
      statusContext: read<string | undefined>(
        "preview",
        preview,
        "status_context",
        undefined,
        "part of a status name",
        isText,
      ),
    };
  }
  if (problems.length > 0) throw new FactoryConfigError(problems);
  return config;
}

/**
 * Glob match. ** is any depth (and **\/ also matches no folder at all), * stays within one folder,
 * and a path written without a glob covers everything inside it, so "supabase/migrations" and
 * ".github/" protect the whole folder.
 */
export function matchGlob(path: string, glob: string): boolean {
  let g = glob.trim().replace(/^\.?\//, "");
  if (g.endsWith("/")) g += "**";
  let pattern = "";
  for (let i = 0; i < g.length;) {
    if (g.startsWith("**/", i) && (i === 0 || g[i - 1] === "/")) {
      pattern += "(?:.*/)?";
      i += 3;
    } else if (g.startsWith("**", i)) {
      pattern += ".*";
      i += 2;
    } else if (g[i] === "*") {
      pattern += "[^/]*";
      i += 1;
    } else {
      pattern += g[i]!.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${pattern}(?:/.*)?$`).test(path);
}

/** The paths that never merge by themselves. */
export function protectedFiles(paths: string[], patterns: string[]): string[] {
  return paths.filter((path) => patterns.some((pattern) => matchGlob(path, pattern)));
}

/** True when a commit status is the deploy preview's. Netlify reports "deploy/netlify". */
export function isPreviewStatus(context: string, statusContext?: string): boolean {
  return statusContext ? context.includes(statusContext) : /deploy-preview|netlify/.test(context);
}

/** A check run on a commit, as far as the deploy preview goes. `app` is the GitHub app's slug. */
export interface DeployCheck {
  name: string;
  app: string;
  status: string;
  conclusion: string | null;
  title: string | null;
}

/**
 * Where the deploy preview of a commit stands. A site linked the old way reports a commit status.
 * One linked through the Netlify GitHub app reports check runs instead ("Pages changed", "Redirect
 * rules"), which finish when the deploy does and are titled "Deploy canceled" when Netlify skipped
 * the build, as it does when nothing it builds changed. "skipped" means there is no preview of this
 * commit to look at.
 */
export function previewState(
  statuses: { context: string; state: string }[],
  checks: DeployCheck[],
  statusContext?: string,
): "pending" | "success" | "failure" | "skipped" {
  const status = statuses.find((s) => isPreviewStatus(s.context, statusContext));
  if (status) {
    if (status.state === "success" || status.state === "pending") return status.state;
    return "failure";
  }
  const deploy = checks.filter(
    (c) =>
      (c.app !== "" && isPreviewStatus(c.app, statusContext)) ||
      isPreviewStatus(c.name, statusContext) ||
      (statusContext !== undefined && c.app !== "" && statusContext.includes(c.app)),
  );
  if (deploy.length === 0 || deploy.some((c) => c.status !== "completed")) return "pending";
  if (deploy.some((c) => /\bcancel/i.test(c.title ?? ""))) return "skipped";
  const fine = ["success", "neutral", "skipped"];
  return deploy.every((c) => fine.includes(c.conclusion ?? "")) ? "success" : "failure";
}

/** Test files don't count towards the size limit: more tests should never make a PR "too big". */
export function isTestFile(path: string): boolean {
  return /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

/** The pages to look at on the preview: the fixed ones plus one per changed file that maps to a page. */
export function previewPages(files: string[], pages: string[], pageFrom?: string): string[] {
  const found = new Set(pages);
  if (pageFrom) {
    const re = new RegExp(pageFrom);
    for (const file of files) {
      const slug = re.exec(file)?.[1];
      if (slug) found.add(`/${slug}`);
    }
  }
  return [...found];
}

/**
 * The model for a build. A --model flag wins, then a `model:<name>` label on the issue, then
 * models.retry when an earlier build of this issue failed, then models.build.
 */
export function buildModel(opts: {
  flag?: string;
  labels: string[];
  retry: boolean;
  models: Models;
}): string | undefined {
  if (opts.flag) return opts.flag;
  const fromLabel = opts.labels.find((l) => /^model:\S+$/.test(l))?.slice("model:".length);
  if (fromLabel) return fromLabel;
  if (opts.retry && opts.models.retry) return opts.models.retry;
  return opts.models.build;
}
