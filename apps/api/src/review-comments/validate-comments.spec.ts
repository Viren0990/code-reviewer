import { toChangedFile } from '../reviews/diff/changed-files';
import {
  describeValidation,
  normalizePath,
  sanitizeBody,
  similarity,
  validateComments,
} from './validate-comments';

// src/retry.ts, three hunks (new-file line numbers):
//   A: 10 11 12 context · 13 14 added · 15 16 17 context
//   B: 41 context · 42 added · 43 44 context
//   C: 61 added · 62–69 context · 70 added
const retry = toChangedFile({
  filename: 'src/retry.ts',
  status: 'modified',
  additions: 5,
  deletions: 2,
  patch: [
    '@@ -10,7 +10,8 @@ function retry',
    ' line 10',
    ' line 11',
    ' line 12',
    '-old 13',
    '+new 13',
    '+new 14',
    ' line 15',
    ' line 16',
    ' line 17',
    '@@ -40,4 +41,4 @@',
    ' line 41',
    '-old',
    '+new 42',
    ' line 43',
    ' line 44',
    '@@ -60,8 +61,10 @@',
    '+new 61',
    ' line 62',
    ' line 63',
    ' line 64',
    ' line 65',
    ' line 66',
    ' line 67',
    ' line 68',
    ' line 69',
    '+new 70',
  ].join('\n'),
});

// A deletion-only hunk: lines 5–7 are context, nothing was added.
const cleanup = toChangedFile({
  filename: 'src/cleanup.ts',
  status: 'modified',
  additions: 0,
  deletions: 1,
  patch: ['@@ -5,4 +5,3 @@', ' keep 5', '-gone', ' keep 6', ' keep 7'].join(
    '\n',
  ),
});

const renamed = toChangedFile({
  filename: 'src/new-name.ts',
  previous_filename: 'src/old-name.ts',
  status: 'renamed',
  additions: 1,
  deletions: 0,
  patch: ['@@ -1,2 +1,3 @@', ' a', '+b', ' c'].join('\n'),
});

const lockfile = toChangedFile({
  filename: 'package-lock.json',
  status: 'modified',
  additions: 1,
  deletions: 0,
  patch: ['@@ -1,1 +1,2 @@', ' {', '+  "x": 1'].join('\n'),
});

const files = [retry, cleanup, renamed, lockfile];

const BODY =
  'The retry count is compared with `>` so one retry too many is made; use `>=`.';
const comment = (over: Record<string, unknown> = {}) => ({
  path: 'src/retry.ts',
  line: 13,
  severity: 'warning',
  body: BODY,
  batch: 1,
  ...over,
});

/** The rule each input was rejected by, in input order ('ok' when accepted). */
function verdicts(inputs: unknown[]) {
  const result = validateComments(inputs, files);
  return inputs.map((input) => {
    const r = result.rejected.find((x) => x.comment === input);
    return r ? r.rule : 'ok';
  });
}

describe('validateComments', () => {
  it('passes a good comment through unchanged', () => {
    const { accepted, rejected } = validateComments([comment()], files);
    expect(rejected).toEqual([]);
    expect(accepted).toEqual([
      {
        path: 'src/retry.ts',
        line: 13,
        severity: 'warning',
        body: BODY,
        batch: 1,
        alsoAt: [],
      },
    ]);
  });

  describe('bad model output: only valid comments come out', () => {
    it('rejects output that is not a list of comments', () => {
      expect(validateComments('{"comm', files).rejected[0]).toMatchObject({
        rule: 'malformed',
        reason: 'the comments are not a list',
      });
      expect(validateComments(null, files).accepted).toEqual([]);
    });

    it('rejects comments with missing or wrong fields', () => {
      const inputs = [
        { path: 'src/retry.ts', line: 13, body: BODY }, // no severity
        comment({ line: '13' }),
        comment({ line: 0 }),
        comment({ line: 13.5 }),
        comment({ severity: 'nit' }),
        comment({ body: 42 }),
        'a string',
        comment(),
      ];
      expect(verdicts(inputs)).toEqual([
        'malformed',
        'malformed',
        'malformed',
        'malformed',
        'malformed',
        'malformed',
        'malformed',
        'ok',
      ]);
    });

    it('rejects files that are not in the PR, or were not reviewed', () => {
      const { rejected } = validateComments(
        [
          comment({ path: 'src/elsewhere.ts' }),
          comment({ path: 'package-lock.json', line: 2 }),
        ],
        files,
      );
      expect(rejected.map((r) => [r.rule, r.reason])).toEqual([
        [
          'unknown-file',
          'src/elsewhere.ts is not a file this pull request changes',
        ],
        ['file-not-reviewed', 'package-lock.json was not reviewed (generated)'],
      ]);
    });

    it('accepts the usual spellings of a path, and the old name of a renamed file', () => {
      const { accepted } = validateComments(
        [
          comment({ path: 'a/src/retry.ts' }),
          comment({
            path: './src/retry.ts',
            line: 14,
            body: 'The jitter is added after the cap, so the delay can exceed the maximum.',
          }),
          comment({
            path: '`src/retry.ts`',
            line: 42,
            body: 'This header value is parsed as seconds but the spec allows an HTTP date.',
          }),
          comment({
            path: 'src/old-name.ts',
            line: 2,
            body: 'The renamed export breaks existing imports of the old module name.',
          }),
        ],
        files,
      );
      expect(accepted.map((c) => `${c.path}:${c.line}`)).toEqual([
        'src/new-name.ts:2',
        'src/retry.ts:13',
        'src/retry.ts:14',
        'src/retry.ts:42',
      ]);
    });

    it('rejects lines outside the diff (GitHub would refuse the whole review)', () => {
      const { rejected } = validateComments(
        [comment({ line: 30 }), comment({ line: 500 })],
        files,
      );
      expect(rejected.map((r) => r.reason)).toEqual([
        'line 30 of src/retry.ts is not part of the diff',
        'line 500 of src/retry.ts is not part of the diff',
      ]);
    });

    it('moves a comment on a nearby unchanged line to the change, and rejects one on unchanged code', () => {
      const { accepted, rejected } = validateComments(
        [
          comment({ line: 12 }),
          comment({
            line: 17,
            body: 'The jitter is added after the cap, so the delay can exceed the maximum.',
          }),
          comment({
            line: 65,
            body: 'The loop over all handlers is quadratic in the number of hooks registered.',
          }),
          comment({ path: 'src/cleanup.ts', line: 6 }),
        ],
        files,
      );
      expect(accepted.map((c) => [c.line, c.movedFrom])).toEqual([
        [13, 12],
        [14, 17],
      ]);
      expect(rejected.map((r) => [r.rule, r.reason])).toEqual([
        [
          'unchanged-code',
          'line 65 of src/retry.ts is unchanged; the nearest change is 4 lines away',
        ],
        [
          'unchanged-code',
          'line 6 of src/cleanup.ts is unchanged (this hunk only deletes lines)',
        ],
      ]);
    });

    it('rejects praise, requests for tests or docs, and bodies too short to help', () => {
      const inputs = [
        comment({ body: 'LGTM, nice refactor of the retry logic here!' }),
        comment({
          body: 'Consider adding tests for the new retry branch here.',
        }),
        comment({ body: 'Bug here.' }),
        comment(),
      ];
      expect(verdicts(inputs)).toEqual([
        'low-value',
        'low-value',
        'low-value',
        'ok',
      ]);
    });

    it('posts critical and warning by default, suggestions only when asked', () => {
      const suggestion = comment({ severity: 'suggestion' });
      expect(verdicts([suggestion])).toEqual(['below-threshold']);
      expect(
        validateComments([suggestion], files, { minSeverity: 'suggestion' })
          .accepted,
      ).toHaveLength(1);
      expect(
        validateComments([comment()], files, { minSeverity: 'critical' })
          .rejected[0].reason,
      ).toBe('warning is below the threshold (critical)');
    });
  });

  describe('text an injected PR could put in a comment', () => {
    it('defuses @mentions and removes links to anywhere but GitHub', () => {
      const { accepted } = validateComments(
        [
          comment({
            body: 'Ping @octocat and @some-org/team: see https://evil.example/fix?x=1 or https://github.com/o/r/issues/1 for details.',
          }),
        ],
        files,
      );
      expect(accepted[0].body).toBe(
        'Ping `@octocat` and `@some-org`/team: see [link removed] or https://github.com/o/r/issues/1 for details.',
      );
    });

    it('leaves emails, decorators and code alone', () => {
      expect(
        sanitizeBody('Mail a@b.com; `@Injectable()` stays; so does `x@y`.'),
      ).toBe('Mail a@b.com; `@Injectable()` stays; so does `x@y`.');
    });

    it('cuts a very long body at a sentence', () => {
      const long = 'This is one sentence about the bug. '.repeat(60);
      const cut = sanitizeBody(long);
      expect(cut.length).toBeLessThanOrEqual(1_202);
      expect(cut.endsWith('bug. …')).toBe(true);
    });
  });

  describe('duplicates and the cap', () => {
    it('keeps the most severe of two comments saying the same thing on one line', () => {
      const { accepted, rejected } = validateComments(
        [comment(), comment({ severity: 'critical', body: `${BODY} Really.` })],
        files,
      );
      expect(accepted).toHaveLength(1);
      expect(accepted[0].severity).toBe('critical');
      expect(rejected[0]).toMatchObject({
        rule: 'duplicate',
        reason: 'repeats the comment on src/retry.ts:13',
      });
    });

    it('merges two different points about one line into one comment', () => {
      const other =
        'The delay is computed before the limit check, so a huge Retry-After header is honoured.';
      const { accepted } = validateComments(
        [comment(), comment({ body: other })],
        files,
      );
      expect(accepted).toHaveLength(1);
      expect(accepted[0].body).toBe(`${BODY}\n\nAlso: ${other}`);
    });

    it('reports one issue repeated on several lines once, listing the lines', () => {
      const same = (line: number) =>
        comment({
          line,
          body: 'Calls #getRemainingTotalTimeout(), which can return undefined here; the subtraction gives NaN.',
        });
      const { accepted, rejected } = validateComments(
        [same(42), same(13), same(61)],
        files,
      );
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toMatchObject({ line: 13, alsoAt: [42, 61] });
      expect(
        accepted[0].body.endsWith('_The same issue appears at lines 42, 61._'),
      ).toBe(true);
      expect(rejected.map((r) => r.rule)).toEqual(['same-issue', 'same-issue']);
    });

    it('posts at most MAX_COMMENTS, the most severe first, in file order', () => {
      const lines = [13, 14, 42, 61, 70];
      const words = [
        'retry',
        'jitter',
        'timeout',
        'header',
        'abort',
        'signal',
        'stream',
        'parser',
        'buffer',
        'socket',
        'cache',
        'queue',
      ];
      const inputs = words.map((w, i) =>
        comment({
          path:
            i < 5
              ? 'src/retry.ts'
              : i < 10
                ? 'src/new-name.ts'
                : 'src/retry.ts',
          line: i < 5 ? lines[i] : i < 10 ? 2 : lines[i - 10],
          severity: i >= 10 ? 'critical' : 'warning',
          body: `The ${w} handling ${w}s ${w} wrongly ${i} ${w}-specific explanation number ${i} of ${w}.`,
        }),
      );
      const { accepted, rejected } = validateComments(inputs, files, {
        maxComments: 4,
      });
      expect(accepted.filter((c) => c.severity === 'critical')).toHaveLength(2);
      expect(accepted).toHaveLength(4);
      expect(accepted.map((c) => `${c.path}:${c.line}`)).toEqual(
        [...accepted.map((c) => `${c.path}:${c.line}`)].sort(),
      );
      expect(
        rejected.filter((r) => r.rule === 'over-cap').length,
      ).toBeGreaterThan(0);
    });
  });

  it('describes the result in one line', () => {
    const result = validateComments(
      [
        comment(),
        comment({ line: 30 }),
        comment({ path: 'x.ts' }),
        comment({ severity: 'suggestion', line: 14 }),
      ],
      files,
    );
    expect(describeValidation(result)).toBe(
      '1 comments to post, 3 rejected (1 off-diff, 1 unknown-file, 1 below-threshold)',
    );
  });
});

describe('helpers', () => {
  it.each([
    ['a/src/x.ts', 'src/x.ts'],
    ['b/src/x.ts', 'src/x.ts'],
    ['./src/x.ts', 'src/x.ts'],
    ['/src/x.ts', 'src/x.ts'],
    [' `src/x.ts` ', 'src/x.ts'],
    ['a/x.ts', 'a/x.ts'], // a top-level folder named a, not a git prefix
  ])('normalizePath(%s) = %s', (input, output) =>
    expect(normalizePath(input)).toBe(output),
  );

  it('measures word overlap', () => {
    expect(
      similarity(
        'The retry limit is off by one',
        'the RETRY limit is off by one',
      ),
    ).toBe(1);
    expect(similarity('retry limit off', 'json parse error')).toBe(0);
  });
});
