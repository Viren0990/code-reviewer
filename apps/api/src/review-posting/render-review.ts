import type { Severity } from '../llm/review-prompt';
import type {
  RejectedComment,
  RejectRule,
  ReviewComment,
} from '../review-comments/validate-comments';

/**
 * Hidden in every review the App posts (an HTML comment: GitHub doesn't render it). It ties
 * the GitHub review to our review row, so a retry can tell "already posted" from "not yet"
 * by asking GitHub, the only place that knows for sure (Day 18).
 */
export function reviewMarker(reviewId: string): string {
  return `<!-- ai-pr-reviewer:review=${reviewId} -->`;
}

export function hasMarker(body: string, reviewId: string): boolean {
  return body.includes(reviewMarker(reviewId));
}

const LABEL: Record<Severity, string> = {
  critical: '🔴 **Critical**',
  warning: '🟠 **Warning**',
  suggestion: '🔵 **Suggestion**',
};

/** The text of one line comment. */
export function renderComment(c: ReviewComment): string {
  return `${LABEL[c.severity]}\n\n${c.body}`;
}

/** What validation dropped, in words a PR author understands. Merged repeats aren't "left out". */
const LEFT_OUT: Partial<Record<RejectRule, string>> = {
  malformed: 'unreadable',
  'unknown-file': 'about a file this PR does not change',
  'file-not-reviewed': 'about a file that was not reviewed',
  'off-diff': 'not on a line of this diff',
  'unchanged-code': 'about code this PR did not change',
  'low-value': 'low value',
  'below-threshold': 'below the severity threshold',
  'over-cap': 'over the limit per review',
};

export interface ReviewSummary {
  reviewId: string;
  headSha: string;
  model: string;
  comments: readonly ReviewComment[];
  rejected: readonly RejectedComment[];
}

/** The review's top-level text: what was found, what was left out, a caveat, the marker. */
export function renderReviewBody(s: ReviewSummary): string {
  const n = s.comments.length;
  const bySeverity = (['critical', 'warning', 'suggestion'] as const)
    .map(
      (sev) =>
        [sev, s.comments.filter((c) => c.severity === sev).length] as const,
    )
    .filter(([, count]) => count > 0)
    .map(([sev, count]) => `${count} ${sev}`)
    .join(', ');

  const leftOut = new Map<string, number>();
  for (const r of s.rejected) {
    const why = LEFT_OUT[r.rule];
    if (why) leftOut.set(why, (leftOut.get(why) ?? 0) + 1);
  }
  const leftOutTotal = [...leftOut.values()].reduce((a, b) => a + b, 0);

  return [
    `### 🤖 AI review of \`${s.headSha.slice(0, 7)}\``,
    '',
    `${n} comment${n === 1 ? '' : 's'}: ${bySeverity}.`,
    ...(leftOutTotal
      ? [
          '',
          `<sub>${leftOutTotal} more ${leftOutTotal === 1 ? 'was' : 'were'} left out (${[...leftOut].map(([why, c]) => `${c} ${why}`).join(', ')}).</sub>`,
        ]
      : []),
    '',
    `<sub>Written by a model (${s.model}) from this diff and related code in the repository. It can be wrong: judge each comment on its merits.</sub>`,
    '',
    reviewMarker(s.reviewId),
  ].join('\n');
}

/**
 * When GitHub refuses the line comments (422), the findings still get through: the same
 * review, with every comment listed in its body instead of on its line.
 */
export function renderFallbackBody(s: ReviewSummary, refusal: string): string {
  const list = s.comments
    .map(
      (c) =>
        `- ${LABEL[c.severity]} \`${c.path}:${c.line}\`\n\n  ${c.body.replace(/\n/g, '\n  ')}`,
    )
    .join('\n\n');
  const body = renderReviewBody(s);
  const marker = reviewMarker(s.reviewId);
  return body.replace(
    marker,
    `<sub>GitHub could not attach these to their lines (${refusal.replace(/[<>]/g, '')}), so they are listed here.</sub>\n\n${list}\n\n${marker}`,
  );
}
