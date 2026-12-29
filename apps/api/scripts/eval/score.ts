import type { GeneratedComment } from '../../src/llm/llm-reviewer';
import type { ReviewComment } from '../../src/review-comments/validate-comments';
import type { Category, EvalCase } from './cases';

/**
 * caught        : a posted comment on the change, for the right reason
 * wrong-reason  : a posted comment on the change, but it doesn't describe the bug
 * suggestion    : the model saw it, but only as a suggestion, which isn't posted
 * missed        : nothing posted on the change
 * quiet         : a clean change, nothing posted (correct)
 * false-positive: a clean change, something posted
 * error         : the case couldn't run (bad `find`, the model's reply unusable)
 */
export type Verdict =
  | 'caught'
  | 'wrong-reason'
  | 'suggestion'
  | 'missed'
  | 'quiet'
  | 'false-positive'
  | 'error';

export interface CaseResult {
  id: string;
  run: number;
  kind: EvalCase['kind'];
  category: Category;
  needsContext: boolean;
  verdict: Verdict;
  changedLines: number[];
  /** What would be posted (after validation). */
  posted: ReviewComment[];
  generated: number;
  rejected: string[];
  promptTokens: number;
  completionTokens: number;
  ms: number;
  /** What retrieval put in the prompt, by label (empty with --no-context). */
  context?: string[];
  problem?: string;
}

/** Within this many lines of a changed line counts as "on the change". */
const NEAR = 2;

export function verdictFor(
  c: EvalCase,
  changedLines: number[],
  posted: ReviewComment[],
  generated: GeneratedComment[],
): Verdict {
  const near = (line: number) =>
    changedLines.some((l) => Math.abs(l - line) <= NEAR);
  const onChange = posted.filter((p) => p.path === c.path && near(p.line));
  if (c.kind === 'clean') return posted.length ? 'false-positive' : 'quiet';
  if (onChange.some((p) => !c.mustMention || c.mustMention.test(p.body)))
    return 'caught';
  if (onChange.length) return 'wrong-reason';
  if (
    generated.some(
      (g) => g.path === c.path && near(g.line) && g.severity === 'suggestion',
    )
  )
    return 'suggestion';
  return 'missed';
}

export interface Summary {
  bugs: number;
  clean: number;
  /** Strict: caught for the right reason. */
  recall: number;
  /** Lenient: any posted comment on the change. */
  flagRate: number;
  falsePositiveRate: number;
  /** Of all comments posted on bug cases, the share that described the planted bug. */
  precision: number;
  byCategory: Record<string, { cases: number; caught: number }>;
  needsContext: { cases: number; caught: number };
  errors: number;
  promptTokens: number;
  completionTokens: number;
  msPerCase: number;
}

export function summarize(
  results: CaseResult[],
  cases: Map<string, EvalCase>,
): Summary {
  const ok = results.filter((r) => r.verdict !== 'error');
  const bugs = ok.filter((r) => r.kind === 'bug');
  const clean = ok.filter((r) => r.kind === 'clean');
  const caught = bugs.filter((r) => r.verdict === 'caught');
  const ratio = (a: number, b: number) => (b ? a / b : 0);

  const byCategory: Summary['byCategory'] = {};
  for (const r of bugs) {
    const cat = (byCategory[r.category] ??= { cases: 0, caught: 0 });
    cat.cases++;
    if (r.verdict === 'caught') cat.caught++;
  }

  // Precision: posted comments on bug cases that describe the bug, over all posted on bug cases.
  let postedOnBugs = 0;
  let describing = 0;
  for (const r of bugs) {
    const c = cases.get(r.id)!;
    for (const p of r.posted) {
      postedOnBugs++;
      const onChange = r.changedLines.some((l) => Math.abs(l - p.line) <= NEAR);
      if (onChange && (!c.mustMention || c.mustMention.test(p.body)))
        describing++;
    }
  }

  const ctx = bugs.filter((r) => r.needsContext);
  return {
    bugs: bugs.length,
    clean: clean.length,
    recall: ratio(caught.length, bugs.length),
    flagRate: ratio(
      bugs.filter((r) => r.verdict === 'caught' || r.verdict === 'wrong-reason')
        .length,
      bugs.length,
    ),
    falsePositiveRate: ratio(
      clean.filter((r) => r.verdict === 'false-positive').length,
      clean.length,
    ),
    precision: ratio(describing, postedOnBugs),
    byCategory,
    needsContext: {
      cases: ctx.length,
      caught: ctx.filter((r) => r.verdict === 'caught').length,
    },
    errors: results.length - ok.length,
    promptTokens: results.reduce((n, r) => n + r.promptTokens, 0),
    completionTokens: results.reduce((n, r) => n + r.completionTokens, 0),
    msPerCase: ratio(
      results.reduce((n, r) => n + r.ms, 0),
      results.length,
    ),
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function formatSummary(s: Summary, label: string): string {
  const cats = Object.entries(s.byCategory)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([cat, v]) =>
        `  ${cat.padEnd(16)} ${String(v.caught).padStart(2)}/${v.cases}`,
    )
    .join('\n');
  return [
    `SUMMARY: ${label}`,
    `  recall (caught, right reason)  ${pct(s.recall)}   (${Math.round(s.recall * s.bugs)}/${s.bugs} bugs)`,
    `  flagged (any comment on it)    ${pct(s.flagRate)}`,
    `  false positives (clean cases)  ${pct(s.falsePositiveRate)}   (of ${s.clean})`,
    `  precision (posted on bugs)     ${pct(s.precision)}`,
    `  needs context                  ${s.needsContext.caught}/${s.needsContext.cases}`,
    `  tokens                         ${s.promptTokens} in, ${s.completionTokens} out`,
    `  time per case                  ${(s.msPerCase / 1000).toFixed(1)} s`,
    ...(s.errors ? [`  errors                         ${s.errors}`] : []),
    'by category',
    cats,
  ].join('\n');
}
