import { toChangedFile } from '../reviews/diff/changed-files';
import type {
  ContextChunk,
  PullRequestContext,
} from '../retrieval/context.types';
import { buildReviewContext, packDiffs } from './build-review-context';
import {
  fileKind,
  fuse,
  mergeOverlaps,
  overlapShare,
  toCandidates,
} from './fusion';
import { INSTRUCTIONS_RESERVE_TOKENS } from './review-context.config';

// A stand-in tokenizer: one token per 4 characters. The real one is checked in the live run.
const count = (text: string) => Math.ceil(text.length / 4);

const chunk = (
  filePath: string,
  startLine: number,
  endLine: number,
  extra: Partial<ContextChunk> = {},
): ContextChunk => ({
  filePath,
  startLine,
  endLine,
  symbolName: null,
  kind: 'function',
  content: Array.from(
    { length: endLine - startLine + 1 },
    (_, i) => `line ${startLine + i} of ${filePath}`,
  ).join('\n'),
  source: 'index',
  ...extra,
});

function patchFile(path: string, start: number, added: number) {
  const lines = Array.from(
    { length: added },
    (_, i) => `+const value${i} = compute(${i});`,
  );
  const patch = `@@ -${start},1 +${start},${added + 1} @@ function run\n context line\n${lines.join('\n')}`;
  return toChangedFile({
    filename: path,
    status: 'modified',
    additions: added,
    deletions: 0,
    patch,
  });
}

const empty: PullRequestContext = {
  changed: [],
  removedSymbols: [],
  callers: [],
  definitions: [],
  similar: [],
};

describe('fileKind', () => {
  it.each([
    ['source/core/Ky.ts', 'source'],
    ['test/hooks.ts', 'test'],
    ['src/merge.spec.ts', 'test'],
    ['test-d/types.ts', 'test'],
    ['readme.md', 'docs'],
    ['docs/guide/intro.ts', 'docs'],
  ])('%s is %s', (path, kind) => expect(fileKind(path)).toBe(kind));
});

describe('fuse', () => {
  const context: PullRequestContext = {
    ...empty,
    changed: [
      {
        ...chunk('src/merge.ts', 1, 20, {
          symbolName: 'merge',
          source: 'pull_request',
        }),
        addedLines: 3,
        referencedSymbols: ['isObject'],
      },
    ],
    callers: [
      {
        symbol: 'merge',
        total: 2,
        inDiff: 0,
        chunks: [chunk('src/a.ts', 1, 10), chunk('test/merge.ts', 1, 10)],
      },
    ],
    definitions: [{ symbol: 'isObject', chunks: [chunk('src/is.ts', 1, 5)] }],
    similar: [
      {
        filePath: 'src/merge.ts',
        newStart: 3,
        chunks: [{ ...chunk('src/a.ts', 1, 10), distance: 0.2 }],
      },
    ],
  };

  it('explains every candidate', () => {
    const reasons = toCandidates(context).map((c) => c.reason);
    expect(reasons).toEqual([
      'changed by this PR (+3 lines)',
      'calls merge, which this PR changes',
      'calls merge, which this PR changes',
      'defines isObject, which the changed code uses',
      'looks like the change at src/merge.ts:3 (similarity 0.80)',
    ]);
  });

  it('adds up the lists a chunk is in, and keeps every reason', () => {
    const [top] = fuse(toCandidates(context));
    expect(top.filePath).toBe('src/a.ts');
    expect(top.score).toBeCloseTo(1 / 61 + 0.5 / 61);
    expect(top.reasons).toHaveLength(2);
    expect(top.retrievers).toEqual(['caller', 'similar']);
  });

  it('ranks a test below source unless it was retrieved for a test change', () => {
    const ranked = fuse(toCandidates(context));
    const test = ranked.find((c) => c.filePath === 'test/merge.ts')!;
    expect(test.score).toBeCloseTo(0.5 / 62);
    expect(ranked.at(-1)).toBe(test);
    expect(
      fuse(toCandidates(context), { usePrior: false }).find(
        (c) => c.filePath === 'test/merge.ts',
      )!.score,
    ).toBeCloseTo(1 / 62);

    const testChange: PullRequestContext = {
      ...empty,
      similar: [
        {
          filePath: 'test/other.ts',
          newStart: 1,
          chunks: [{ ...chunk('test/merge.ts', 1, 10), distance: 0.1 }],
        },
      ],
    };
    expect(fuse(toCandidates(testChange))[0].score).toBeCloseTo(0.5 / 61);
  });
});

describe('mergeOverlaps', () => {
  const ranked = (c: ContextChunk, score: number, reason: string) => ({
    ...c,
    score,
    reasons: [reason],
    anchorPaths: [],
    retrievers: [] as never[],
  });

  it('measures overlap against the shorter chunk, only within one file and version', () => {
    expect(overlapShare(chunk('a.ts', 1, 10), chunk('a.ts', 6, 30))).toBe(0.5);
    expect(overlapShare(chunk('a.ts', 1, 10), chunk('b.ts', 1, 10))).toBe(0);
    expect(
      overlapShare(
        chunk('a.ts', 1, 10),
        chunk('a.ts', 1, 10, { source: 'pull_request' }),
      ),
    ).toBe(0);
  });

  it('merges a mostly-overlapping chunk into the better one, which takes the wider range', () => {
    const [merged, ...rest] = mergeOverlaps([
      ranked(chunk('a.ts', 10, 20), 0.03, 'similar'),
      ranked(chunk('a.ts', 1, 40), 0.01, 'caller'),
      ranked(chunk('a.ts', 50, 60), 0.02, 'other'),
    ]);
    expect(merged).toMatchObject({
      startLine: 1,
      endLine: 40,
      score: 0.04,
      reasons: ['similar', 'caller'],
    });
    expect(rest.map((c) => c.startLine)).toEqual([50]);
  });

  it('folds context that repeats the changed code into it', () => {
    const changed = ranked(
      chunk('a.ts', 1, 20, { source: 'pull_request' }),
      Infinity,
      'changed',
    );
    const kept = mergeOverlaps(
      [
        ranked(
          chunk('a.ts', 5, 15, { source: 'pull_request' }),
          0.02,
          'caller of b',
        ),
      ],
      [changed],
    );
    expect(kept).toEqual([]);
    expect(changed.reasons).toEqual(['changed', 'caller of b']);
  });
});

describe('buildReviewContext', () => {
  const file = patchFile('src/merge.ts', 10, 5);
  const context: PullRequestContext = {
    ...empty,
    changed: [
      {
        ...chunk('src/merge.ts', 8, 20, {
          symbolName: 'merge',
          source: 'pull_request',
        }),
        addedLines: 5,
        referencedSymbols: [],
      },
    ],
    callers: [
      {
        symbol: 'merge',
        total: 30,
        inDiff: 0,
        chunks: Array.from({ length: 30 }, (_, i) =>
          chunk(`src/caller${i}.ts`, 1, 40),
        ),
      },
    ],
  };

  it('fits the budget, best context last, and records what was left out', () => {
    const { budget, batches } = buildReviewContext([file], context, count, {
      inputTokens: 4_000,
    });
    expect(budget).toEqual({
      input: 4_000,
      available: 4_000 - INSTRUCTIONS_RESERVE_TOKENS,
      diff: Math.floor((4_000 - INSTRUCTIONS_RESERVE_TOKENS) / 2),
    });
    const [batch] = batches;
    expect(batch.tokens.total).toBeLessThanOrEqual(budget.available);
    expect(batch.included[0]).toMatchObject({
      section: 'changed_code',
      label: 'src/merge.ts:8-20',
    });
    expect(batch.dropped.length).toBeGreaterThan(0);
    expect(batch.included.length + batch.dropped.length).toBe(31);

    // Callers were ranked caller0, caller1, …: the best is right before the changed code.
    const order = [...batch.prompt.matchAll(/--- (src\/caller\d+)\.ts/g)].map(
      (m) => m[1],
    );
    expect(order.at(-1)).toBe('src/caller0');
    expect(batch.prompt.indexOf('<context>')).toBeLessThan(
      batch.prompt.indexOf('<changed_code>'),
    );
    expect(batch.prompt.indexOf('<changed_code>')).toBeLessThan(
      batch.prompt.indexOf('<diff>'),
    );
    expect(batch.prompt).toContain('   11 + const value0 = compute(0);');
  });

  it('with nothing retrieved, is just the diff', () => {
    const [batch] = buildReviewContext([file], empty, count).batches;
    expect(batch.prompt.startsWith('<diff>')).toBe(true);
    expect(batch.included).toEqual([]);
  });

  it('splits a diff bigger than the budget into batches, each within budget', () => {
    const files = Array.from({ length: 6 }, (_, i) =>
      patchFile(`src/f${i}.ts`, 1, 60),
    );
    const { budget, batches } = buildReviewContext(files, empty, count, {
      inputTokens: 4_000,
    });
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flatMap((b) => b.files).sort()).toEqual(
      files.map((f) => f.path).sort(),
    );
    for (const b of batches)
      expect(b.tokens.diff).toBeLessThanOrEqual(budget.diff);
  });

  it('only gives a batch the context retrieved for its own files', () => {
    const files = [
      patchFile('src/a.ts', 1, 100),
      patchFile('src/b.ts', 1, 100),
    ];
    const ctx: PullRequestContext = {
      ...empty,
      similar: [
        {
          filePath: 'src/b.ts',
          newStart: 1,
          chunks: [{ ...chunk('src/near-b.ts', 1, 5), distance: 0.1 }],
        },
      ],
    };
    const { batches } = buildReviewContext(files, ctx, count, {
      inputTokens: 4_000,
    });
    expect(batches).toHaveLength(2);
    const withB = batches.find((b) => b.files.includes('src/b.ts'))!;
    const withA = batches.find((b) => b.files.includes('src/a.ts'))!;
    expect(withB.included.map((c) => c.label)).toEqual(['src/near-b.ts:1-5']);
    expect(withA.included).toEqual([]);
  });

  it('splits one huge file by hunks and cuts a huge hunk, recording the cut', () => {
    const huge = patchFile('src/huge.ts', 1, 600);
    const parts = packDiffs([huge], 1_000, count).flat();
    expect(parts.every((p) => p.file.path === 'src/huge.ts')).toBe(true);
    const { batches } = buildReviewContext([huge], empty, count, {
      inputTokens: 3_500,
    });
    expect(batches).toHaveLength(1);
    expect(batches[0].omitted).toEqual([
      {
        filePath: 'src/huge.ts',
        newStart: 1,
        lines: expect.any(Number) as unknown,
      },
    ]);
    expect(batches[0].prompt).toMatch(
      /… \d+ more lines of this hunk not shown/,
    );
    expect(batches[0].tokens.total).toBeLessThanOrEqual(2_000);
  });

  it('puts source files before tests when packing', () => {
    const files = [
      patchFile('test/a.ts', 1, 80),
      patchFile('src/a.ts', 1, 20),
      patchFile('src/b.ts', 1, 80),
    ];
    const batches = packDiffs(files, 1_500, count);
    expect(batches[0].map((p) => p.file.path)).toContain('src/b.ts');
  });
});

describe('buildReviewContext, trimming', () => {
  it('when the real total is over, drops the weakest context, not the best', () => {
    // A counter that charges extra for the whole prompt, as a tokenizer merging across blocks might.
    const lumpy = (text: string) =>
      Math.ceil(text.length / 4) +
      (text.includes('<diff>') && text.includes('<context>') ? 400 : 0);
    const file = patchFile('src/merge.ts', 10, 5);
    const context: PullRequestContext = {
      ...empty,
      callers: [
        {
          symbol: 'merge',
          total: 30,
          inDiff: 0,
          chunks: Array.from({ length: 30 }, (_, i) =>
            chunk(`src/caller${i}.ts`, 1, 40),
          ),
        },
      ],
    };
    const [batch] = buildReviewContext([file], context, lumpy, {
      inputTokens: 4_000,
    }).batches;
    expect(batch.tokens.total).toBeLessThanOrEqual(
      4_000 - INSTRUCTIONS_RESERVE_TOKENS,
    );
    const trimmed = batch.dropped.filter(
      (d) => d.why === 'trimmed to fit the total',
    );
    expect(trimmed.length).toBeGreaterThan(0);
    expect(batch.included.map((c) => c.label)).toContain('src/caller0.ts:1-40');
    expect(
      Math.min(...batch.included.map((c) => c.score)),
    ).toBeGreaterThanOrEqual(Math.max(...trimmed.map((d) => d.score)));
  });
});

describe('buildReviewContext, changed code', () => {
  const file = patchFile('src/big.ts', 10, 3);
  const changed = Array.from({ length: 12 }, (_, i) => ({
    ...chunk('src/big.ts', 1 + i * 100, 60 + i * 100, {
      source: 'pull_request' as const,
    }),
    addedLines: 12 - i,
    referencedSymbols: [],
  }));
  // Every changed chunk overlaps the batch's hunk range only if the hunk covers it: make one hunk span them all.
  const wide = {
    ...file,
    hunks: [{ ...file.hunks[0], newStart: 1, newLines: 1_200 }],
  };

  it('leaves room for context when the changed functions alone would fill the prompt', () => {
    const context: PullRequestContext = {
      ...empty,
      changed,
      callers: [
        {
          symbol: 'x',
          total: 5,
          inDiff: 0,
          chunks: Array.from({ length: 5 }, (_, i) =>
            chunk(`src/c${i}.ts`, 1, 20),
          ),
        },
      ],
    };
    const [batch] = buildReviewContext([wide], context, count, {
      inputTokens: 4_500 + INSTRUCTIONS_RESERVE_TOKENS,
    }).batches;
    expect(batch.tokens.context).toBeGreaterThan(0);
    expect(batch.included.filter((c) => c.section === 'context')).toHaveLength(
      5,
    );
    expect(batch.tokens.total).toBeLessThanOrEqual(4_500);
  });

  it('gives changed code the room context did not need', () => {
    const [batch] = buildReviewContext([wide], { ...empty, changed }, count, {
      inputTokens: 4_500 + INSTRUCTIONS_RESERVE_TOKENS,
    }).batches;
    const capped = buildReviewContext(
      [wide],
      {
        ...empty,
        changed,
        callers: [
          {
            symbol: 'x',
            total: 5,
            inDiff: 0,
            chunks: Array.from({ length: 5 }, (_, i) =>
              chunk(`src/c${i}.ts`, 1, 20),
            ),
          },
        ],
      },
      count,
      { inputTokens: 4_500 + INSTRUCTIONS_RESERVE_TOKENS },
    ).batches[0];
    expect(batch.tokens.changedCode).toBeGreaterThan(capped.tokens.changedCode);
  });

  it('skips a changed function the diff already shows', () => {
    const shown: PullRequestContext = {
      ...empty,
      changed: [
        {
          ...chunk('src/big.ts', 10, 13, { source: 'pull_request' }),
          addedLines: 3,
          referencedSymbols: [],
        },
      ],
    };
    const [batch] = buildReviewContext([file], shown, count).batches;
    expect(batch.included).toEqual([]);
    expect(batch.dropped[0].why).toBe('the diff already shows 100% of it');
  });
});

describe('unsure callers', () => {
  const context: PullRequestContext = {
    ...empty,
    changed: [
      {
        ...chunk('source/core/Ky.ts', 10, 30, {
          symbolName: 'Ky.create',
          source: 'pull_request',
        }),
        addedLines: 2,
        referencedSymbols: [],
      },
    ],
    callers: [
      {
        symbol: 'create',
        total: 3,
        inDiff: 0,
        chunks: [
          chunk('source/utils/merge.ts', 1, 10, {
            content: 'const copy = Object.create(null);',
          }),
          chunk('source/index.ts', 1, 10, {
            content: 'return Ky.create(input, options);',
          }),
          chunk('source/core/Ky.ts', 40, 50, {
            content: 'return this.create(x);',
          }),
        ],
      },
    ],
  };

  it("down-ranks a caller that never mentions the changed method's class, and says why", () => {
    const ranked = fuse(toCandidates(context));
    // merge.ts was ranked first by the graph; with half the weight it drops to last.
    expect(ranked.map((c) => c.filePath)).toEqual([
      'source/index.ts',
      'source/core/Ky.ts',
      'source/utils/merge.ts',
    ]);
    const merge = ranked.find((c) => c.filePath === 'source/utils/merge.ts')!;
    expect(merge.score).toBeCloseTo(0.5 / 61);
    expect(merge.reasons).toEqual([
      'calls create, which this PR changes (maybe another create: it never mentions Ky)',
    ]);
    expect(
      ranked.find((c) => c.filePath === 'source/index.ts')!.reasons,
    ).toEqual(['calls create, which this PR changes']);
  });
});
