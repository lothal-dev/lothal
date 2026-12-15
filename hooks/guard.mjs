#!/usr/bin/env node
// Claude Code PreToolUse hook: blocks what the builder may not do and says what to do instead.
// Each block is logged to LIGHTSOUT_STATE_DIR/blocked.jsonl for the run record.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { blockReason } from "./guard-rules.mjs";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
const reason = blockReason(input.tool_name, input.tool_input, input.cwd || process.cwd());
if (!reason) process.exit(0);
if (process.env.LIGHTSOUT_STATE_DIR) {
  try {
    appendFileSync(
      join(process.env.LIGHTSOUT_STATE_DIR, "blocked.jsonl"),
      JSON.stringify({ tool: input.tool_name, input: input.tool_input, reason }) + "\n",
    );
  } catch {
    // Logging is best effort.
  }
}
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Blocked by lightsout: ${reason}`,
    },
  }),
);
