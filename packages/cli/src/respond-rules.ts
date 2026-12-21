// Which comments on a factory pull request are requests from a person the factory should act on.

export interface GhUser {
  login: string;
  type?: string;
}
export interface PrComment {
  id: number;
  user: GhUser;
  author_association: string;
  body: string | null;
  created_at: string;
  html_url?: string;
}
export interface PrReview {
  id: number;
  user: GhUser;
  author_association: string;
  state: string;
  body: string | null;
  submitted_at: string;
  html_url?: string;
  /** The commit the review was left on. */
  commit_id?: string;
}
export interface PrReviewComment extends PrComment {
  path: string;
  line?: number | null;
  original_line?: number | null;
}

export interface PersonRequest {
  author: string;
  at: string;
  text: string;
  where?: string;
  url?: string;
}

/** Only people who can push to the repo: anyone can comment on a public repo. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function isPerson(user: GhUser, association: string): boolean {
  return TRUSTED.has(association) && user.type !== "Bot" && !user.login.endsWith("[bot]");
}

// Not @lothal-dev or @lothal-dev/team: the org shares the name.
export const MENTION = /(^|\s)@lothal(?![\w-])/i;

/** Requests after `since` (ISO time), oldest first. */
export function personRequests(
  comments: PrComment[],
  reviews: PrReview[],
  reviewComments: PrReviewComment[],
  since: string,
): PersonRequest[] {
  const after = (t: string) => t > since;
  const out: PersonRequest[] = [];
  for (const c of comments) {
    if (!isPerson(c.user, c.author_association) || !after(c.created_at)) continue;
    const body = (c.body ?? "").trim();
    if (!MENTION.test(body)) continue;
    out.push({
      author: c.user.login,
      at: c.created_at,
      text: body.replace(MENTION, " ").trim(),
      url: c.html_url,
    });
  }
  for (const r of reviews) {
    if (!isPerson(r.user, r.author_association) || !after(r.submitted_at)) continue;
    if (r.state !== "CHANGES_REQUESTED" && r.state !== "COMMENTED") continue;
    const body = (r.body ?? "").trim();
    if (body) out.push({ author: r.user.login, at: r.submitted_at, text: body, url: r.html_url });
  }
  for (const c of reviewComments) {
    if (!isPerson(c.user, c.author_association) || !after(c.created_at)) continue;
    const body = (c.body ?? "").trim();
    if (!body) continue;
    const line = c.line ?? c.original_line;
    out.push({
      author: c.user.login,
      at: c.created_at,
      text: body,
      where: line ? `${c.path}:${line}` : c.path,
      url: c.html_url,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

const MARKER = /<!-- lothal:respond upto=(\S+) round=(\d+) -->/;

export function respondMarker(upto: string, round: number): string {
  return `<!-- lothal:respond upto=${upto} round=${round} -->`;
}

/** The last handled request time and round, from the factory's own earlier replies. */
export function lastRespond(bodies: string[]): { upto: string; round: number } {
  let last = { upto: "", round: 0 };
  for (const body of bodies) {
    const m = MARKER.exec(body);
    if (m) last = { upto: m[1]!, round: Number(m[2]) };
  }
  return last;
}

/**
 * People who asked for changes and haven't approved since. A PR a person asked to change waits
 * for that person: the gate never merges past them.
 */
export function peopleWaiting(
  comments: PrComment[],
  reviews: PrReview[],
  reviewComments: PrReviewComment[],
): string[] {
  const asked = new Map<string, string>();
  for (const r of personRequests(comments, reviews, reviewComments, "")) {
    if (!asked.has(r.author) || asked.get(r.author)! < r.at) asked.set(r.author, r.at);
  }
  for (const r of reviews) {
    if (r.state === "CHANGES_REQUESTED" && isPerson(r.user, r.author_association)) {
      const t = asked.get(r.user.login);
      if (!t || t < r.submitted_at) asked.set(r.user.login, r.submitted_at);
    }
  }
  const waiting: string[] = [];
  for (const [login, at] of asked) {
    const approved = reviews.some(
      (r) => r.user.login === login && r.state === "APPROVED" && r.submitted_at > at,
    );
    if (!approved) waiting.push(login);
  }
  return waiting.sort();
}

/** People with write access whose latest review approves this exact commit. */
export function approvalsAt(reviews: PrReview[], sha: string): string[] {
  const latest = new Map<string, PrReview>();
  for (const r of reviews) {
    if (!isPerson(r.user, r.author_association) || r.state === "COMMENTED") continue;
    const prev = latest.get(r.user.login);
    if (!prev || prev.submitted_at < r.submitted_at) latest.set(r.user.login, r);
  }
  return [...latest.values()]
    .filter((r) => r.state === "APPROVED" && r.commit_id === sha)
    .map((r) => r.user.login)
    .sort();
}
