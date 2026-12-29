import type { CrawledFile } from './crawler.util';
import { planFileSync, type ExistingFile } from './file-sync';

function crawled(filePath: string, contentHash: string): CrawledFile {
  return {
    filePath,
    contentHash,
    extension: '.ts',
    language: 'typescript',
    rawContent: '',
    size: 10,
  };
}

describe('planFileSync', () => {
  const existing: ExistingFile[] = [
    { id: 'id-same', filePath: 'src/same.ts', contentHash: 'h1' },
    { id: 'id-edit', filePath: 'src/edit.ts', contentHash: 'h2' },
    { id: 'id-gone', filePath: 'src/gone.ts', contentHash: 'h3' },
  ];

  it('sorts files into added, changed (same row), removed and unchanged', () => {
    const plan = planFileSync(existing, [
      crawled('src/same.ts', 'h1'),
      crawled('src/edit.ts', 'h2-new'),
      crawled('src/new.ts', 'h4'),
    ]);

    expect(plan.unchanged).toBe(1);
    expect(plan.changed).toEqual([
      {
        id: 'id-edit',
        file: expect.objectContaining({ filePath: 'src/edit.ts' }) as unknown,
      },
    ]);
    expect(plan.added.map((f) => f.filePath)).toEqual(['src/new.ts']);
    expect(plan.removedIds).toEqual(['id-gone']);
  });

  it('treats a rename as a delete plus an add, even with identical content', () => {
    const plan = planFileSync(
      [{ id: 'id-a', filePath: 'a.ts', contentHash: 'h' }],
      [crawled('b.ts', 'h')],
    );
    expect(plan.removedIds).toEqual(['id-a']);
    expect(plan.added.map((f) => f.filePath)).toEqual(['b.ts']);
  });

  it('adds everything on a first index', () => {
    const plan = planFileSync([], [crawled('a.ts', 'h'), crawled('b.ts', 'h')]);
    expect(plan.added).toHaveLength(2);
    expect(plan).toMatchObject({ changed: [], removedIds: [], unchanged: 0 });
  });

  it('marks every kept file as changed when full, so it is re-chunked', () => {
    const plan = planFileSync(
      existing,
      [crawled('src/same.ts', 'h1'), crawled('src/edit.ts', 'h2')],
      true,
    );
    expect(plan.changed.map((c) => c.id)).toEqual(['id-same', 'id-edit']);
    expect(plan.unchanged).toBe(0);
    expect(plan.removedIds).toEqual(['id-gone']);
  });

  it('does nothing when nothing changed', () => {
    const plan = planFileSync(
      existing,
      existing.map((e) => crawled(e.filePath, e.contentHash)),
    );
    expect(plan).toMatchObject({
      added: [],
      changed: [],
      removedIds: [],
      unchanged: 3,
    });
  });
});
