import { toChangedFile } from '../reviews/diff/changed-files';
import { excludedRanges, RetrievalService } from './retrieval.service';

jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));
// The model isn't loaded in unit tests: words stand in for tokens, vectors are fake.
jest.mock('../indexing/embedding/model', () => {
  const measure = (text: string) => text.split(/\s+/).filter(Boolean).length;
  return {
    tokenBudget: () => Promise.resolve({ max: 400, measure, newlineCost: 0 }),
    tokenCounter: () => Promise.resolve(measure),
    embedPassages: (texts: string[]) =>
      Promise.resolve(texts.map(() => [0.1, 0.2])),
  };
});

const HEAD_SRC = `import { helper } from './helper';

export function changed(a: number) {
  return helper(a) + 1;
}

export function caller() {
  return changed(2);
}
`;
const SRC_PATCH =
  "@@ -3,3 +3,3 @@ import { helper } from './helper';\n export function changed(a: number) {\n-  return helper(a);\n+  return helper(a) + 1;\n }";

const TEST_SRC = `import { changed } from '../src/a';

test('changed', () => {
  expect(changed(1)).toBe(2);
});
`;
const TEST_PATCH =
  "@@ -3,3 +3,3 @@ import { changed } from '../src/a';\n test('changed', () => {\n-  expect(changed(1)).toBe(1);\n+  expect(changed(1)).toBe(2);\n });";

describe('RetrievalService.forPullRequest', () => {
  const github = { getFileContent: jest.fn() };
  const graph = {
    callersOf: jest.fn(),
    definitionsOf: jest.fn(),
    indexedSymbolsByPath: jest.fn(),
  };
  const vectors = { similarChunks: jest.fn() };
  const service = new RetrievalService(
    github as never,
    graph as never,
    vectors as never,
  );

  const files = [
    toChangedFile({
      filename: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: SRC_PATCH,
    }),
    toChangedFile({
      filename: 'test/a.test.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch: TEST_PATCH,
    }),
  ];
  const pr = {
    repoId: 'repo-1',
    owner: 'o',
    name: 'r',
    headSha: 'h',
    files,
    token: 'ghs',
  };
  const indexChunk = (filePath: string, symbolName: string | null) => ({
    filePath,
    startLine: 1,
    endLine: 5,
    symbolName,
    kind: 'FUNCTION',
    content: '…',
    source: 'index' as const,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    github.getFileContent.mockImplementation(
      (_o: string, _r: string, path: string) =>
        Promise.resolve(path === 'src/a.ts' ? HEAD_SRC : TEST_SRC),
    );
    graph.indexedSymbolsByPath.mockResolvedValue(
      new Map([['src/a.ts', ['changed', 'caller']]]),
    );
    graph.callersOf.mockImplementation((_repo: string, symbols: string[]) =>
      Promise.resolve(
        symbols.map((symbol) => ({
          symbol,
          total: 2,
          inDiff: 0,
          chunks: [
            indexChunk('test/other.test.ts', null),
            indexChunk('src/other.ts', 'useIt'),
          ],
        })),
      ),
    );
    graph.definitionsOf.mockImplementation((_repo: string, symbols: string[]) =>
      Promise.resolve(
        symbols.map((symbol) => ({
          symbol,
          chunks: [indexChunk('src/helper.ts', symbol)],
        })),
      ),
    );
    vectors.similarChunks.mockResolvedValue([]);
  });

  it('finds the changed function from the head version and fetches files at the head commit', async () => {
    const context = await service.forPullRequest(pr);
    expect(github.getFileContent).toHaveBeenCalledWith(
      'o',
      'r',
      'src/a.ts',
      'h',
      'ghs',
    );
    expect(context.changed.map((c) => [c.filePath, c.symbolName])).toEqual([
      ['src/a.ts', 'changed'],
      ['test/a.test.ts', null],
    ]);
    expect(context.removedSymbols).toEqual([]);
  });

  it("lists callers source first, the PR's own callers included, and counts the ones already in the diff", async () => {
    const context = await service.forPullRequest(pr);
    const changed = context.callers.find((c) => c.symbol === 'changed')!;
    // caller() in the PR's head is a local caller; the changed test chunk calls it too, but is in the diff.
    expect(
      changed.chunks.map((c) => `${c.filePath}:${c.symbolName}:${c.source}`),
    ).toEqual([
      'src/a.ts:caller:pull_request',
      'src/other.ts:useIt:index',
      'test/other.test.ts:null:index',
    ]);
    expect(changed).toMatchObject({ total: 4, inDiff: 1 });
    // The index is never asked about the PR's own files: its copy of them is stale.
    expect(graph.callersOf).toHaveBeenCalledWith(
      'repo-1',
      ['changed'],
      ['src/a.ts', 'test/a.test.ts'],
    );
  });

  it('looks up what changed code uses, without test definitions for names source code uses', async () => {
    const context = await service.forPullRequest(pr);
    expect(graph.definitionsOf).toHaveBeenCalledWith(
      'repo-1',
      ['helper'],
      expect.any(Array),
      { includeTests: false },
    );
    expect(graph.definitionsOf).toHaveBeenCalledWith(
      'repo-1',
      ['expect', 'test', 'toBe'],
      expect.any(Array),
    );
    expect(context.definitions.map((d) => d.symbol)).toEqual([
      'helper',
      'expect',
      'test',
      'toBe',
    ]);
  });

  it("prefers a definition from the PR's head over the index (a function the PR adds is not indexed yet)", async () => {
    const withNew = HEAD_SRC.replace(
      "import { helper } from './helper';",
      'export function helper(x: number) {\n  return x;\n}',
    );
    github.getFileContent.mockImplementation(
      (_o: string, _r: string, path: string) =>
        Promise.resolve(path === 'src/a.ts' ? withNew : TEST_SRC),
    );
    const patch =
      "@@ -1,6 +1,8 @@\n-import { helper } from './helper';\n+export function helper(x: number) {\n+  return x;\n+}\n \n export function changed(a: number) {\n-  return helper(a);\n+  return helper(a) + 1;\n }\n ";
    const file = toChangedFile({
      filename: 'src/a.ts',
      status: 'modified',
      additions: 4,
      deletions: 2,
      patch,
    });
    expect(file.notReviewed).toBeNull();

    const context = await service.forPullRequest({ ...pr, files: [file] });
    // helper is changed code itself here, so it's not looked up as a definition at all.
    expect(context.changed.map((c) => c.symbolName)).toEqual([
      'helper',
      'changed',
    ]);
    expect(graph.definitionsOf).not.toHaveBeenCalledWith(
      'repo-1',
      expect.arrayContaining(['helper']),
      expect.anything(),
      expect.anything(),
    );
  });

  it('searches for similar code with one query per hunk, excluding the old side of each hunk', async () => {
    await service.forPullRequest(pr);
    expect(vectors.similarChunks).toHaveBeenCalledTimes(2);
    expect(vectors.similarChunks).toHaveBeenCalledWith(
      'repo-1',
      [0.1, 0.2],
      3,
      [
        { filePath: 'src/a.ts', startLine: 3, endLine: 5 },
        { filePath: 'test/a.test.ts', startLine: 3, endLine: 5 },
      ],
    );
  });
});

describe('excludedRanges', () => {
  it("excludes a hunk's old lines (under the old name for a rename) and all of a deleted file", () => {
    expect(
      excludedRanges([
        toChangedFile({
          filename: 'new.ts',
          previous_filename: 'old.ts',
          status: 'renamed',
          additions: 1,
          deletions: 1,
          patch: '@@ -10,2 +10,2 @@\n a\n-b\n+c',
        }),
        toChangedFile({
          filename: 'gone.ts',
          status: 'removed',
          additions: 0,
          deletions: 1,
          patch: '@@ -1 +0,0 @@\n-x',
        }),
      ]),
    ).toEqual([
      { filePath: 'old.ts', startLine: 10, endLine: 11 },
      { filePath: 'gone.ts', startLine: 1, endLine: 2 ** 31 - 1 },
    ]);
  });
});
