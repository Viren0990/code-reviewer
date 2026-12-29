import * as fs from 'node:fs';
import * as path from 'node:path';
import { commentableLines, parsePatch, PatchParseError } from './patch';
import {
  addedLines,
  isGeneratedPath,
  skipReasonFor,
  summarize,
  toChangedFile,
  type GithubPullRequestFile,
} from './changed-files';

const FIXTURES = path.join(__dirname, '__fixtures__');

/**
 * Splits real `git diff` output into GitHub's per-file shape: the patch is everything from
 * the first @@ on, without the trailing newline, exactly as the PR files API returns it.
 */
function gitDiffAsGithubFiles(
  diff: string,
): Record<string, { patch: string; header: string }> {
  const files: Record<string, { patch: string; header: string }> = {};
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const name = /^diff --git a\/\S+ b\/(\S+)/.exec(section)![1];
    const at = section.indexOf('\n@@');
    files[name] = {
      header: section.slice(0, at),
      patch: section.slice(at + 1).replace(/\n$/, ''),
    };
  }
  return files;
}

const gitFiles = gitDiffAsGithubFiles(
  fs.readFileSync(path.join(FIXTURES, 'git-diff.patch'), 'utf8'),
);

describe('parsePatch on real git output', () => {
  it('numbers lines in a modified file, including an empty context line', () => {
    const [hunk] = parsePatch(gitFiles['math.js'].patch);
    expect(hunk).toMatchObject({
      oldStart: 3,
      oldLines: 5,
      newStart: 3,
      newLines: 6,
      section: 'export function add(a, b) {',
    });
    expect(hunk.lines[1]).toEqual({
      type: 'context',
      text: '',
      oldLine: 4,
      newLine: 4,
    });
    expect(hunk.lines.find((l) => l.type === 'add')).toEqual({
      type: 'add',
      text: '  if (b === undefined) return a;',
      oldLine: null,
      newLine: 6,
    });
    // After the added line the new numbering is one ahead of the old.
    expect(hunk.lines[4]).toMatchObject({
      type: 'context',
      oldLine: 6,
      newLine: 7,
    });
  });

  it('parses several hunks in one file', () => {
    const hunks = parsePatch(gitFiles['long.txt'].patch);
    expect(hunks.map((h) => [h.oldStart, h.newStart, h.section])).toEqual([
      [1, 1, ''],
      [15, 15, 'line14'],
    ]);
    expect(hunks[1].lines.filter((l) => l.type === 'add')).toEqual([
      { type: 'add', text: 'LINE18', oldLine: null, newLine: 18 },
    ]);
  });

  it('parses a new file (@@ -0,0 +1 @@, the count of 1 left out)', () => {
    expect(gitFiles['added.js'].header).toContain('new file mode');
    const [hunk] = parsePatch(gitFiles['added.js'].patch);
    expect(hunk).toMatchObject({
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
    });
    expect(hunk.lines).toEqual([
      { type: 'add', text: 'brand new', oldLine: null, newLine: 1 },
    ]);
  });

  it('parses a deleted file: only old lines', () => {
    expect(gitFiles['gone.js'].header).toContain('deleted file mode');
    const [hunk] = parsePatch(gitFiles['gone.js'].patch);
    expect(hunk).toMatchObject({
      oldStart: 1,
      oldLines: 2,
      newStart: 0,
      newLines: 0,
    });
    expect(
      hunk.lines.every((l) => l.type === 'del' && l.newLine === null),
    ).toBe(true);
    expect(commentableLines([hunk]).size).toBe(0);
  });

  it('parses a renamed file with an edit, numbered by the new file', () => {
    expect(gitFiles['after.js'].header).toMatch(
      /rename from before\.js\nrename to after\.js/,
    );
    const [hunk] = parsePatch(gitFiles['after.js'].patch);
    expect(hunk.lines.map((l) => [l.type, l.oldLine, l.newLine])).toEqual([
      ['context', 1, 1],
      ['del', 2, null],
      ['add', null, 2],
      ['context', 3, 3],
    ]);
  });

  it('treats "\\ No newline at end of file" as a note on the line above, not a line', () => {
    const [hunk] = parsePatch(gitFiles['tail.txt'].patch);
    expect(hunk.lines).toEqual([
      {
        type: 'del',
        text: 'last line no newline',
        oldLine: 1,
        newLine: null,
        noNewlineAtEnd: true,
      },
      {
        type: 'add',
        text: 'last line changed',
        oldLine: null,
        newLine: 1,
        noNewlineAtEnd: true,
      },
    ]);
  });
});

describe('parsePatch rejects what it cannot trust', () => {
  it('rejects a hunk whose header counts do not match its lines (a truncated patch)', () => {
    expect(() => parsePatch('@@ -1,3 +1,3 @@\n a\n-b\n+c')).toThrow(
      PatchParseError,
    );
  });

  it('rejects text before the first hunk header', () => {
    expect(() => parsePatch('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b')).toThrow(
      PatchParseError,
    );
  });

  it('parses an empty patch as no hunks', () => {
    expect(parsePatch('')).toEqual([]);
  });
});

describe('commentableLines', () => {
  it('is the added and context lines on the new side: what GitHub accepts a comment on', () => {
    const lines = commentableLines(parsePatch(gitFiles['long.txt'].patch));
    expect([...lines]).toEqual([1, 2, 3, 4, 5, 6, 15, 16, 17, 18, 19, 20]);
    expect(lines.has(10)).toBe(false); // between the hunks: not in the diff
  });
});

describe('a real pull request from GitHub (sindresorhus/ky#600)', () => {
  const files = JSON.parse(
    fs.readFileSync(path.join(FIXTURES, 'ky-pr-600-files.json'), 'utf8'),
  ) as GithubPullRequestFile[];
  const changed = files.map(toChangedFile);

  it("parses every patch, and the line counts agree with GitHub's", () => {
    for (const [i, file] of changed.entries()) {
      const lines = file.hunks.flatMap((h) => h.lines);
      expect(lines.filter((l) => l.type === 'add')).toHaveLength(
        files[i].additions,
      );
      expect(lines.filter((l) => l.type === 'del')).toHaveLength(
        files[i].deletions,
      );
      expect(file.notReviewed).not.toBe('unparseable');
    }
  });

  it('reviews modified and added files, not the removed one', () => {
    expect(changed.map((f) => [f.path, f.notReviewed])).toEqual([
      ['package.json', null],
      ['source/core/Ky.ts', null],
      ['test/helpers/with-performance-observer.ts', 'removed'],
      ['test/helpers/with-performance.ts', null],
      ['test/retry.ts', null],
    ]);
  });

  it('lists added lines with their new line numbers', () => {
    const ky = addedLines(changed[1]);
    expect(ky[0]).toEqual({
      path: 'source/core/Ky.ts',
      newLine: 182,
      text: '\t\tif (this._options.json !== undefined) {',
    });
  });

  it('summarizes the PR and finds it small enough to review', () => {
    const summary = summarize(changed);
    expect(summary).toMatchObject({
      files: 5,
      reviewedFiles: 4,
      notReviewed: { removed: 1 },
    });
    expect(skipReasonFor(summary)).toBeNull();
  });
});

describe('toChangedFile', () => {
  const file = (
    over: Partial<GithubPullRequestFile>,
  ): GithubPullRequestFile => ({
    filename: 'src/a.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '@@ -0,0 +1 @@\n+x',
    ...over,
  });

  it('skips generated files', () => {
    expect(
      toChangedFile(file({ filename: 'package-lock.json' })).notReviewed,
    ).toBe('generated');
  });

  it('skips a pure rename (no patch, nothing changed)', () => {
    const renamed = toChangedFile(
      file({
        status: 'renamed',
        previous_filename: 'src/old.ts',
        additions: 0,
        patch: undefined,
      }),
    );
    expect(renamed).toMatchObject({
      previousPath: 'src/old.ts',
      notReviewed: 'unchanged',
      hunks: [],
    });
  });

  it('skips a file whose patch GitHub left out (binary, or too large)', () => {
    expect(toChangedFile(file({ patch: undefined })).notReviewed).toBe(
      'no-patch',
    );
  });

  it('marks a corrupt patch unparseable instead of failing the whole review', () => {
    expect(
      toChangedFile(file({ patch: '@@ -1,5 +1,5 @@\n x' })).notReviewed,
    ).toBe('unparseable');
  });
});

describe('isGeneratedPath', () => {
  it.each([
    'yarn.lock',
    'web/pnpm-lock.yaml',
    'dist/index.js',
    'src/__snapshots__/a.snap',
    'app.min.js',
    'api.pb.go',
  ])('treats %s as generated', (p) => expect(isGeneratedPath(p)).toBe(true));
  it.each([
    'src/build.ts',
    'docs/distribution.md',
    'src/vendors.ts',
    'lock.ts',
  ])('treats %s as source', (p) => expect(isGeneratedPath(p)).toBe(false));
});

describe('skipReasonFor', () => {
  it('skips a PR with nothing to review, or one too large', () => {
    expect(
      skipReasonFor({
        files: 2,
        reviewedFiles: 0,
        reviewedLines: 0,
        notReviewed: { generated: 2 },
      }),
    ).toMatch(/nothing to review/);
    expect(
      skipReasonFor({
        files: 51,
        reviewedFiles: 51,
        reviewedLines: 100,
        notReviewed: {},
      }),
    ).toMatch(/51 files/);
    expect(
      skipReasonFor({
        files: 3,
        reviewedFiles: 3,
        reviewedLines: 1501,
        notReviewed: {},
      }),
    ).toMatch(/1501 changed lines/);
  });
});
