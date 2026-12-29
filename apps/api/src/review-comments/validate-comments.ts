import type { ChangedFile } from '../reviews/diff/changed-files';
import { SEVERITIES, type Severity } from '../llm/review-prompt';
import {
  MAX_BODY_CHARS,
  MAX_COMMENTS,
  MIN_BODY_CHARS,
  MIN_SEVERITY,
  SAME_ISSUE_SIMILARITY,
  SNAP_DISTANCE,
} from './review-comments.config';

/** A comment that may be posted: on a changed line of a reviewed file of this PR. */
export interface ReviewComment {
  path: string;
  line: number;
  severity: Severity;
  body: string;
  /** The prompt (Day 15 batch) it came from. */
  batch: number;
  /** Set when the model named an unchanged line and the comment moved to the nearest change. */
  movedFrom?: number;
  /** Other lines of the same file where the model reported the same issue. */
  alsoAt: number[];
}

export type RejectRule =
  | 'malformed'
  | 'unknown-file'
  | 'file-not-reviewed'
  | 'off-diff'
  | 'unchanged-code'
  | 'low-value'
  | 'below-threshold'
  | 'duplicate'
  | 'same-issue'
  | 'over-cap';

export interface RejectedComment {
  /** As the model wrote it (or as far as it could be read). */
  comment: unknown;
  rule: RejectRule;
  reason: string;
}

export interface ValidationResult {
  /** In file and line order, ready to post. */
  accepted: ReviewComment[];
  rejected: RejectedComment[];
}

export interface ValidateOptions {
  minSeverity?: Severity;
  maxComments?: number;
}

const RANK: Record<Severity, number> = {
  critical: 3,
  warning: 2,
  suggestion: 1,
};

/**
 * The gate between the model and GitHub (Day 17). The model's output is untrusted data:
 * a reply can be malformed, point at a file or line that isn't in the diff (GitHub would
 * refuse the whole review), repeat itself, nitpick, or carry text an injected PR put
 * there. In order:
 *
 *   shape → file (normalized path, must be a reviewed file) → line (must be a changed
 *   line; an unchanged line within SNAP_DISTANCE moves to the change) → body (sanitized:
 *   mentions defused, foreign links removed, length capped) → value (not praise, not
 *   too short) → severity threshold → duplicates merged → cap
 *
 * Nothing is dropped silently: every rejection says which rule and why.
 */
export function validateComments(
  raw: unknown,
  files: readonly ChangedFile[],
  options: ValidateOptions = {},
): ValidationResult {
  const minSeverity = options.minSeverity ?? MIN_SEVERITY;
  const maxComments = options.maxComments ?? MAX_COMMENTS;
  const rejected: RejectedComment[] = [];
  const reject = (comment: unknown, rule: RejectRule, reason: string) => {
    rejected.push({ comment, rule, reason });
  };

  if (!Array.isArray(raw)) {
    reject(raw, 'malformed', 'the comments are not a list');
    return { accepted: [], rejected };
  }

  const byPath = new Map(files.map((f) => [f.path, f]));
  const byOldPath = new Map(
    files.filter((f) => f.previousPath).map((f) => [f.previousPath!, f]),
  );
  const candidates: ReviewComment[] = [];

  for (const item of raw as unknown[]) {
    if (!isGenerated(item)) {
      reject(item, 'malformed', 'not a {path, line, severity, body} comment');
      continue;
    }

    // ── file ──
    // The exact path first: a repo may really have a folder named `a`.
    const lookup = (p: string) => byPath.get(p) ?? byOldPath.get(p);
    const file = lookup(item.path.trim()) ?? lookup(normalizePath(item.path));
    if (!file) {
      reject(
        item,
        'unknown-file',
        `${item.path} is not a file this pull request changes`,
      );
      continue;
    }
    if (file.notReviewed !== null) {
      reject(
        item,
        'file-not-reviewed',
        `${file.path} was not reviewed (${file.notReviewed})`,
      );
      continue;
    }

    // ── line ──
    const placed = placeOnChange(file, item.line);
    if ('reason' in placed) {
      reject(item, placed.rule, placed.reason);
      continue;
    }

    // ── body ──
    const body = sanitizeBody(item.body);
    const lowValue = lowValueReason(body);
    if (lowValue) {
      reject(item, 'low-value', lowValue);
      continue;
    }

    // ── severity ──
    if (RANK[item.severity] < RANK[minSeverity]) {
      reject(
        item,
        'below-threshold',
        `${item.severity} is below the threshold (${minSeverity})`,
      );
      continue;
    }

    candidates.push({
      path: file.path,
      line: placed.line,
      severity: item.severity,
      body,
      batch: typeof item.batch === 'number' ? item.batch : 1,
      ...(placed.line !== item.line && { movedFrom: item.line }),
      alsoAt: [],
    });
  }

  // ── duplicates: most severe first, so the one kept is the one that matters most ──
  candidates.sort(
    (a, b) =>
      RANK[b.severity] - RANK[a.severity] ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );
  const kept: ReviewComment[] = [];
  for (const c of candidates) {
    const sameLine = kept.find((k) => k.path === c.path && k.line === c.line);
    if (sameLine) {
      if (similarity(sameLine.body, c.body) >= SAME_ISSUE_SIMILARITY) {
        reject(c, 'duplicate', `repeats the comment on ${c.path}:${c.line}`);
      } else {
        // Two different points about one line: one comment, both points.
        sameLine.body += `\n\nAlso: ${c.body}`;
        reject(
          c,
          'duplicate',
          `merged into the comment on ${c.path}:${c.line}`,
        );
      }
      continue;
    }
    const sameIssue = kept.find(
      (k) =>
        k.path === c.path &&
        similarity(k.body, c.body) >= SAME_ISSUE_SIMILARITY,
    );
    if (sameIssue) {
      sameIssue.alsoAt.push(c.line);
      reject(
        c,
        'same-issue',
        `same issue as ${sameIssue.path}:${sameIssue.line}; listed there`,
      );
      continue;
    }
    kept.push(c);
  }

  // ── cap ──
  for (const c of kept.splice(maxComments)) {
    reject(
      c,
      'over-cap',
      `more than ${maxComments} comments; the less severe are left out`,
    );
  }

  for (const c of kept) {
    if (c.alsoAt.length) {
      c.alsoAt.sort((a, b) => a - b);
      c.body += `\n\n_The same issue appears at line${c.alsoAt.length > 1 ? 's' : ''} ${c.alsoAt.join(', ')}._`;
    }
  }
  kept.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return { accepted: kept, rejected };
}

interface Generated {
  path: string;
  line: number;
  severity: Severity;
  body: string;
  batch?: unknown;
}

/** Stored JSON is read back from the database: check it as if it came from the model. */
function isGenerated(value: unknown): value is Generated {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.path === 'string' &&
    Number.isInteger(c.line) &&
    (c.line as number) > 0 &&
    SEVERITIES.includes(c.severity as Severity) &&
    typeof c.body === 'string'
  );
}

/** `a/src/x.ts`, `./src/x.ts`, `/src/x.ts` and `` `src/x.ts` `` all mean src/x.ts. */
export function normalizePath(path: string): string {
  return path
    .trim()
    .replace(/^`|`$/g, '')
    .replace(/^(?:[ab]\/(?=.*\/)|\.\/|\/)+/, '');
}

type Placement = { line: number } | { rule: RejectRule; reason: string };

/**
 * A changed (added) line stays. An unchanged line of a hunk moves to the nearest added
 * line within SNAP_DISTANCE of the same hunk (models sometimes point at the line before
 * or after); otherwise the comment is about code this PR didn't change. Outside every
 * hunk, GitHub can't place it at all.
 */
export function placeOnChange(file: ChangedFile, line: number): Placement {
  for (const hunk of file.hunks) {
    const right = hunk.lines.filter((l) => l.newLine !== null);
    if (!right.some((l) => l.newLine === line)) continue;
    const added = right.filter((l) => l.type === 'add').map((l) => l.newLine!);
    if (added.includes(line)) return { line };
    const nearest = added.sort(
      (a, b) => Math.abs(a - line) - Math.abs(b - line) || a - b,
    )[0];
    if (nearest !== undefined && Math.abs(nearest - line) <= SNAP_DISTANCE)
      return { line: nearest };
    return {
      rule: 'unchanged-code',
      reason:
        nearest === undefined
          ? `line ${line} of ${file.path} is unchanged (this hunk only deletes lines)`
          : `line ${line} of ${file.path} is unchanged; the nearest change is ${Math.abs(nearest - line)} lines away`,
    };
  }
  return {
    rule: 'off-diff',
    reason: `line ${line} of ${file.path} is not part of the diff`,
  };
}

/**
 * What the model wrote, made safe to post as the App:
 * - `@name` would notify that person (an injected PR could make the bot ping anyone):
 *   wrapped in backticks, where GitHub doesn't notify;
 * - links to anywhere but github.com are removed (the bot must not post a link a PR
 *   author chose);
 * - long bodies are cut at a sentence boundary.
 */
export function sanitizeBody(body: string): string {
  let text = body
    .trim()
    .replace(/https?:\/\/[^\s)>\]]+/gi, (url) =>
      /^https:\/\/github\.com\//i.test(url) ? url : '[link removed]',
    )
    .replace(/(^|[^\w`/])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\b/g, '$1`@$2`');
  if (text.length > MAX_BODY_CHARS) {
    const cut = text.slice(0, MAX_BODY_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'));
    text = `${end > MAX_BODY_CHARS / 2 ? cut.slice(0, end + 1) : cut} …`;
  }
  return text;
}

const PRAISE =
  /^(lgtm|looks good|nice|great|good (catch|job|work|change)|well done)\b/i;
const OFF_TOPIC =
  /\bconsider adding (more )?(tests?|test coverage|documentation|docs|comments|jsdoc)\b/i;

/**
 * Deliberately narrow: only what the instructions already exclude and a pattern can
 * recognize without judging the content. Judging content is the model's job.
 */
function lowValueReason(body: string): string | null {
  if (body.length < MIN_BODY_CHARS)
    return `too short to be useful (${body.length} characters)`;
  if (PRAISE.test(body)) return 'praise, not a problem';
  if (OFF_TOPIC.test(body))
    return 'asks for tests or docs, which the review instructions exclude';
  return null;
}

/** Jaccard similarity of the comments' words (3+ letters, case-folded): 1 = same words. */
export function similarity(a: string, b: string): number {
  const words = (s: string) =>
    new Set(s.toLowerCase().match(/[a-z0-9_#$.]{3,}/g) ?? []);
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

/** One line for logs. */
export function describeValidation({
  accepted,
  rejected,
}: ValidationResult): string {
  const counts = new Map<RejectRule, number>();
  for (const r of rejected) counts.set(r.rule, (counts.get(r.rule) ?? 0) + 1);
  const why = [...counts].map(([rule, n]) => `${n} ${rule}`).join(', ');
  return `${accepted.length} comments to post, ${rejected.length} rejected${why ? ` (${why})` : ''}`;
}
