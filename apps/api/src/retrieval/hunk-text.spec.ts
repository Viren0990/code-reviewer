import { toChangedFile } from '../reviews/diff/changed-files';
import { parsePatch } from '../reviews/diff/patch';
import { hunkQueries, hunkQuery } from './hunk-text';

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

describe('hunkQuery', () => {
  const [hunk] = parsePatch(
    '@@ -1,3 +1,4 @@ export class Ky {\n a();\n-b();\n+c();\n+d();\n e();',
  );

  it("embeds the new side under the same header as indexed chunks, git's section as the symbol", () => {
    expect(hunkQuery('src/ky.ts', hunk, words, 100)).toEqual({
      filePath: 'src/ky.ts',
      newStart: 1,
      text: 'file: src/ky.ts\nsymbol: export class Ky {\n\na();\nc();\nd();\ne();',
      changes: 3,
    });
  });

  it('stops adding lines at the token budget', () => {
    expect(hunkQuery('src/ky.ts', hunk, words, 9)!.text).toBe(
      'file: src/ky.ts\nsymbol: export class Ky {\n\na();\nc();',
    );
  });

  it('skips a hunk with nothing on the new side', () => {
    const [deletion] = parsePatch('@@ -1,2 +0,0 @@\n-a();\n-b();');
    expect(hunkQuery('src/ky.ts', deletion, words, 100)).toBeNull();
  });
});

describe('hunkQueries', () => {
  it('searches reviewed files only, biggest change first, up to the cap', () => {
    const files = [
      toChangedFile({
        filename: 'a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1,2 @@\n x\n+y',
      }),
      toChangedFile({
        filename: 'b.ts',
        status: 'modified',
        additions: 3,
        deletions: 0,
        patch: '@@ -1 +1,4 @@\n x\n+y\n+z\n+w',
      }),
      toChangedFile({
        filename: 'yarn.lock',
        status: 'modified',
        additions: 9,
        deletions: 0,
        patch: '@@ -1 +1,2 @@\n x\n+y',
      }),
    ];
    expect(hunkQueries(files, words, 100, 10).map((q) => q.filePath)).toEqual([
      'b.ts',
      'a.ts',
    ]);
    expect(hunkQueries(files, words, 100, 1)).toHaveLength(1);
  });
});
