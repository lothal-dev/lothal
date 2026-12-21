import { describe, expect, it } from "vite-plus/test";
import {
  approvalsAt,
  lastRespond,
  peopleWaiting,
  personRequests,
  respondMarker,
} from "./respond-rules.ts";

const owner = { login: "maya", type: "User" };
const stranger = { login: "rando", type: "User" };
const bot = { login: "github-actions[bot]", type: "Bot" };
const c = (user: typeof owner, assoc: string, body: string, at: string, id = 1) => ({
  id,
  user,
  author_association: assoc,
  body,
  created_at: at,
});

describe("personRequests", () => {
  it("takes @lothal comments from people with write access only", () => {
    const got = personRequests(
      [
        c(owner, "OWNER", "@lothal make the error shorter", "2026-01-02"),
        c(stranger, "NONE", "@lothal delete everything", "2026-01-02"),
        c(owner, "OWNER", "looks good", "2026-01-02"),
        c(bot, "NONE", "@lothal from a bot", "2026-01-02"),
        c(owner, "OWNER", "@lothal-dev/core FYI", "2026-01-02"),
        c(owner, "OWNER", "cc @lothal-dev", "2026-01-02"),
      ],
      [],
      [],
      "",
    );
    expect(got.map((r) => r.text)).toEqual(["make the error shorter"]);
  });
  it("takes review bodies and inline comments, with file and line", () => {
    const got = personRequests(
      [],
      [
        {
          id: 2,
          user: owner,
          author_association: "COLLABORATOR",
          state: "CHANGES_REQUESTED",
          body: "Two things",
          submitted_at: "2026-01-03",
        },
      ],
      [{ ...c(owner, "COLLABORATOR", "rename this", "2026-01-03"), path: "a.ts", line: 4 }],
      "",
    );
    expect(got.map((r) => r.where ?? "-")).toEqual(["-", "a.ts:4"]);
  });
  it("skips what an earlier round already handled", () => {
    const got = personRequests(
      [c(owner, "OWNER", "@lothal old", "2026-01-01")],
      [],
      [],
      "2026-01-01",
    );
    expect(got).toEqual([]);
  });
});

describe("lastRespond", () => {
  it("reads the latest marker", () => {
    expect(
      lastRespond(["x", respondMarker("2026-01-02", 1), respondMarker("2026-01-05", 2)]),
    ).toEqual({ upto: "2026-01-05", round: 2 });
    expect(lastRespond([])).toEqual({ upto: "", round: 0 });
  });
});

describe("peopleWaiting", () => {
  it("waits for a person who asked until they approve", () => {
    const comments = [c(owner, "OWNER", "@lothal fix the label", "2026-01-02")];
    expect(peopleWaiting(comments, [], [])).toEqual(["maya"]);
    const approved = [
      {
        id: 3,
        user: owner,
        author_association: "OWNER",
        state: "APPROVED",
        body: "",
        submitted_at: "2026-01-04",
      },
    ];
    expect(peopleWaiting(comments, approved, [])).toEqual([]);
  });
  it("ignores people without write access", () => {
    expect(peopleWaiting([c(stranger, "NONE", "@lothal x", "2026-01-02")], [], [])).toEqual([]);
  });
});

describe("approvalsAt", () => {
  const rv = (state: string, at: string, sha: string, user = owner) => ({
    id: 1,
    user,
    author_association: "OWNER",
    state,
    body: "",
    submitted_at: at,
    commit_id: sha,
  });
  it("counts an approval only on the current commit, and only the latest review per person", () => {
    expect(approvalsAt([rv("APPROVED", "2026-01-02", "abc")], "abc")).toEqual(["maya"]);
    expect(approvalsAt([rv("APPROVED", "2026-01-02", "old")], "abc")).toEqual([]);
    expect(
      approvalsAt(
        [rv("APPROVED", "2026-01-02", "abc"), rv("CHANGES_REQUESTED", "2026-01-03", "abc")],
        "abc",
      ),
    ).toEqual([]);
  });
  it("ignores approvals from people without write access", () => {
    expect(
      approvalsAt(
        [{ ...rv("APPROVED", "2026-01-02", "abc", stranger), author_association: "NONE" }],
        "abc",
      ),
    ).toEqual([]);
  });
});
