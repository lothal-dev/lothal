// Repeated failures: the same step failing the same way on one issue, run after run.
import { createHash } from "node:crypto";

/** After this many identical failures on one issue, the factory stops and asks a person. */
export const GIVE_UP_AFTER = 3;

const MARKER = /<!-- lightsout-failure: ([0-9a-f]{12})(?: (\S+))? -->/g;

/**
 * A short fingerprint of a failure. Numbers, hex ids, paths under temp folders and times change
 * from run to run without the cause changing, so they're blanked first.
 */
export function failureFingerprint(step: string, error: string): string {
  const cause = error
    .toLowerCase()
    .replace(/\/(?:tmp|private|var|home|users)\/\S+/g, "<path>")
    .replace(/\b[0-9a-f]{7,}\b/g, "<id>")
    .replace(/\d+/g, "0")
    .replace(/\s+/g, " ")
    .trim();
  const what = step.replace(/#\d+/g, "#0");
  return createHash("sha256").update(`${what}\n${cause}`).digest("hex").slice(0, 12);
}

/** The hidden line a failure comment carries, so a later run can count it. */
export function failureMarker(fingerprint: string, runLink: string): string {
  return `<!-- lightsout-failure: ${fingerprint}${runLink ? ` ${runLink}` : ""} -->`;
}

/** Run links of earlier failures with this fingerprint, oldest first, from trusted comments. */
export function earlierFailures(bodies: string[], fingerprint: string): string[] {
  return (
    bodies
      // Only the last marker: the factory appends it after error output that could quote one.
      .map((body) => [...body.matchAll(MARKER)].at(-1))
      .filter((m) => m?.[1] === fingerprint)
      .map((m) => m?.[2] ?? "")
  );
}

/** Whether this failure, added to the earlier ones, means the factory should stop retrying. */
export function shouldGiveUp(earlier: number): boolean {
  return earlier + 1 >= GIVE_UP_AFTER;
}
