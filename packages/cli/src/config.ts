// factory.yaml, read without a YAML library: only the keys the factory needs.

export interface FactoryConfig {
  install: string;
  ready: string;
  maxChangedLines: number;
  /** Rounds where the builder answers the reviewer's findings before the gate decides. */
  reviewFixRounds: number;
  gateMode: "observe" | "auto";
  neverAuto: string[];
  /** Deploy preview for a PR: URL with {pr}, pages always captured, and a regex that maps a changed file to a page. */
  preview?: { url: string; pages: string[]; pageFrom?: string };
}

export const DEFAULT_NEVER_AUTO = [
  ".github/**",
  ".claude/**",
  "factory.yaml",
  "package.json",
  "pnpm-lock.yaml",
];

/** The lines of a top-level block, such as "gate:". */
function block(text: string, name: string): string {
  return new RegExp(`^${name}:\\s*$([\\s\\S]*?)(?=^\\S|(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
}

function scalar(blockText: string, key: string): string | undefined {
  const value = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, "m").exec(blockText)?.[1];
  return value?.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
}

function list(blockText: string, key: string): string[] | undefined {
  const match = new RegExp(
    `^(\\s+)${key}:\\s*$([\\s\\S]*?)(?=^\\1\\S|^\\S|(?![\\s\\S]))`,
    "m",
  ).exec(blockText);
  if (!match) return undefined;
  return match[2]
    .split("\n")
    .map((line) => /^\s+-\s+(.+?)\s*$/.exec(line)?.[1])
    .filter((item): item is string => Boolean(item))
    .map((item) => item.replace(/^["']|["']$/g, ""));
}

export function parseFactoryYaml(text: string): FactoryConfig {
  const project = block(text, "project");
  const intake = block(text, "intake");
  const build = block(text, "build");
  const gate = block(text, "gate");
  return {
    install: scalar(project, "install") ?? "pnpm install",
    ready: scalar(project, "ready") ?? "pnpm ready",
    maxChangedLines: Number(scalar(intake, "max_changed_lines") ?? 200),
    reviewFixRounds: Number(scalar(build, "review_fix_rounds") ?? 1),
    gateMode: scalar(gate, "mode") === "auto" ? "auto" : "observe",
    neverAuto: list(gate, "never_auto") ?? DEFAULT_NEVER_AUTO,
    preview: previewConfig(block(text, "preview")),
  };
}

/** Glob match with ** (any depth) and * (within one folder). */
export function matchGlob(path: string, glob: string): boolean {
  const pattern = glob
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${pattern}$`).test(path);
}

/** Test files don't count towards the size limit: more tests should never make a PR "too big". */
export function isTestFile(path: string): boolean {
  return /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

function previewConfig(blockText: string): FactoryConfig["preview"] {
  const url = scalar(blockText, "url");
  if (!url) return undefined;
  return {
    url,
    pages: list(blockText, "pages") ?? ["/"],
    pageFrom: scalar(blockText, "page_from"),
  };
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
