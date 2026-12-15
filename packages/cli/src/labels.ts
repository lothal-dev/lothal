// The labels the factory uses, and the board column each one stands for.
import { run } from "./shared.ts";

export interface FactoryLabel {
  name: string;
  color: string;
  description: string;
  /** The board column a card with this label belongs in. */
  column: "To do" | "In progress" | "In review" | "Blocked" | null;
}

export const LABELS: FactoryLabel[] = [
  {
    name: "factory",
    color: "5319e7",
    description: "Approved: the factory may build this issue",
    column: "To do",
  },
  {
    name: "triaged",
    color: "0e8a16",
    description: "Triage found it ready; a maintainer can approve it",
    column: null,
  },
  {
    name: "needs-info",
    color: "fbca04",
    description: "Needs more detail before the factory can build it",
    column: "Blocked",
  },
  {
    name: "building",
    color: "1d76db",
    description: "The factory is building this issue",
    column: "In progress",
  },
  {
    name: "factory-failed",
    color: "b60205",
    description: "A factory run failed; see the comment",
    column: "Blocked",
  },
  {
    name: "factory-paused",
    color: "c2e0c6",
    description: "Waiting on a usage limit or an outage; retried automatically",
    column: "Blocked",
  },
  {
    name: "needs-person",
    color: "d93f0b",
    description: "The factory gate wants a person to look",
    column: "In review",
  },
  {
    name: "would-merge",
    color: "0e8a16",
    description: "The gate would merge this (observe mode)",
    column: "In review",
  },
  {
    name: "triage",
    color: "c5def5",
    description: "Ask lightsout to triage this issue",
    column: null,
  },
];

/** Creates every factory label, or brings its colour and description up to date. */
export function syncLabels(cwd: string, approvalLabel = "factory"): string[] {
  const done: string[] = [];
  for (const label of LABELS) {
    const name = label.name === "factory" ? approvalLabel : label.name;
    run(
      "gh",
      [
        "label",
        "create",
        name,
        "--color",
        label.color,
        "--description",
        label.description,
        "--force",
      ],
      cwd,
    );
    done.push(name);
  }
  return done;
}
