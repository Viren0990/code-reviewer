import { chunkFile, type FileChunk } from './chunker';
import { splitIntoWindows, type SizeBudget } from './windows';

function bySymbol(chunks: FileChunk[], name: string): FileChunk {
  const chunk = chunks.find((c) => c.symbolName === name);
  if (!chunk)
    throw new Error(
      `no chunk named ${name}: ${chunks.map((c) => c.symbolName).join(', ')}`,
    );
  return chunk;
}

describe('chunkFile: referenced symbols (Day 4)', () => {
  it('records calls, constructors, types, decorators and PascalCase values in TypeScript', async () => {
    const source = [
      'import { Injectable } from "@nestjs/common";',
      'import { parseUrl } from "./url";',
      '',
      '@Injectable()',
      'export class RepoService {',
      '  constructor(private readonly client: GithubClient) {}',
      '',
      '  async load(url: string): Promise<RepoInfo> {',
      '    const { owner } = parseUrl(url);',
      '    const repo = await this.client.getRepository(owner);',
      '    return new RepoInfo(repo, ChunkKind.FUNCTION, MAX_FILES);',
      '  }',
      '}',
    ].join('\n');

    const chunks = await chunkFile('src/repo.service.ts', source);
    const service = bySymbol(chunks, 'RepoService');

    expect(service.referencedSymbols).toEqual(
      expect.arrayContaining([
        'ChunkKind',
        'GithubClient',
        'Injectable',
        'MAX_FILES',
        'RepoInfo',
        'getRepository',
        'parseUrl',
      ]),
    );
    // Its own name, built-ins and plain local variables are not references.
    expect(service.referencedSymbols).not.toContain('RepoService');
    expect(service.referencedSymbols).not.toContain('Promise');
    expect(service.referencedSymbols).not.toContain('owner');
  });

  it("leaves import lines without references: they name symbols but don't use them", async () => {
    const source = [
      'import { Foo, bar } from "./x";',
      '',
      'export function run() {',
      '  return bar(new Foo());',
      '}',
    ].join('\n');

    const chunks = await chunkFile('a.ts', source);

    const importWindow = chunks.find((c) => c.kind === 'WINDOW')!;
    expect(importWindow.referencedSymbols).toEqual([]);
    expect(bySymbol(chunks, 'run').referencedSymbols).toEqual(['Foo', 'bar']);
  });

  it('does not list a recursive function as referencing itself', async () => {
    const chunks = await chunkFile(
      'f.js',
      'function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }\n',
    );
    expect(bySymbol(chunks, 'fact').referencedSymbols).toEqual([]);
  });

  it('records JSX components in .tsx files', async () => {
    const source = [
      'export function Page() {',
      '  return <Layout><Header title={formatTitle()} /></Layout>;',
      '}',
    ].join('\n');
    const chunks = await chunkFile('page.tsx', source);
    expect(bySymbol(chunks, 'Page').referencedSymbols).toEqual([
      'Header',
      'Layout',
      'formatTitle',
    ]);
  });

  it('records calls, method calls, base classes and annotations in Python', async () => {
    const source = [
      'from app.models import Base',
      '',
      'class UserRepo(Base):',
      '    def find(self, user_id: UserId) -> User:',
      '        row = self.session.query_one(user_id)',
      '        return to_user(row)',
    ].join('\n');

    const chunks = await chunkFile('repo.py', source);

    expect(bySymbol(chunks, 'UserRepo').referencedSymbols).toEqual([
      'Base',
      'User',
      'UserId',
      'query_one',
      'to_user',
    ]);
  });

  it('gives each method of a split class only the references on its own lines', async () => {
    const body = (name: string, call: string) => [
      `  ${name}() {`,
      ...Array.from(
        { length: 30 },
        (_, i) => `    const v${i} = ${call}(${i}); // padding padding`,
      ),
      '  }',
    ];
    const source = [
      'class Big {',
      ...body('first', 'alpha'),
      ...body('second', 'beta'),
      '}',
    ].join('\n');

    const chunks = await chunkFile('big.ts', source);

    expect(bySymbol(chunks, 'Big.first').referencedSymbols).toEqual(['alpha']);
    expect(bySymbol(chunks, 'Big.second').referencedSymbols).toEqual(['beta']);
  });

  it('gives files without a grammar no references', async () => {
    const chunks = await chunkFile(
      'main.go',
      'func main() { fmt.Println(Hello()) }\n',
    );
    expect(chunks.every((c) => c.referencedSymbols.length === 0)).toBe(true);
  });
});

describe('splitIntoWindows: sizing (Day 6)', () => {
  const lines = Array.from(
    { length: 22 },
    (_, i) => `line ${String(i).padStart(2, '0')} ${'x'.repeat(40)}`,
  ); // 48 chars each

  it('splits evenly instead of leaving a tiny last window', () => {
    // 22 lines × 49 ≈ 1077 chars against a 500 budget: greedy filling gives 10, 10, 2+overlap lines.
    const budget: SizeBudget = {
      max: 500,
      measure: (t) => t.length,
      newlineCost: 1,
    };
    const windows = splitIntoWindows(lines, 1, { budget, overlapLines: 0 });

    const lineCounts = windows.map((w) => w.endLine - w.startLine + 1);
    expect(lineCounts.reduce((a, b) => a + b)).toBe(22);
    expect(Math.min(...lineCounts)).toBeGreaterThanOrEqual(6);
    expect(windows.every((w) => w.content.length <= 500)).toBe(true);
  });

  it('measures with any unit: newlines are free when counting tokens', () => {
    // Each line "costs" 10 units; 5 lines fit in 50 only if newlines cost nothing.
    const budget: SizeBudget = { max: 50, measure: () => 10, newlineCost: 0 };
    const windows = splitIntoWindows(lines.slice(0, 5), 1, {
      budget,
      overlapLines: 0,
    });
    expect(windows).toHaveLength(1);
  });

  it('cuts a line longer than the budget into pieces that each fit', () => {
    const budget: SizeBudget = {
      max: 100,
      measure: (t) => Math.ceil(t.length / 3),
      newlineCost: 0,
    };
    const minified = 'a'.repeat(1000); // 334 units
    const windows = splitIntoWindows([minified], 7, { budget });
    expect(
      windows.every(
        (w) => w.startLine === 7 && budget.measure(w.content) <= 100,
      ),
    ).toBe(true);
    expect(windows.map((w) => w.content).join('')).toBe(minified);
  });
});
