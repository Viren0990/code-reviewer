import { buildEmbeddingText, hashEmbeddingText } from './embedding-text';
import { EMBEDDING_HEADER_MAX_TOKENS } from './embedding.config';

// One "token" per character keeps these tests independent of the real tokenizer.
const countChars = (text: string) => text.length;

describe('buildEmbeddingText', () => {
  it('puts the file and symbol above the code', () => {
    const text = buildEmbeddingText(
      { filePath: 'src/a.ts', symbolName: 'Foo.bar', content: 'bar() {}' },
      countChars,
    );
    expect(text).toBe('file: src/a.ts\nsymbol: Foo.bar\n\nbar() {}');
  });

  it('omits the symbol line for WINDOW chunks', () => {
    expect(
      buildEmbeddingText(
        { filePath: 'a.py', symbolName: null, content: 'x = 1' },
        countChars,
      ),
    ).toBe('file: a.py\n\nx = 1');
  });

  it('drops leading folders until the header fits its budget', () => {
    const deep =
      Array.from({ length: 20 }, (_, i) => `folder${i}`).join('/') + '/file.ts';
    const text = buildEmbeddingText(
      { filePath: deep, symbolName: null, content: 'code' },
      countChars,
    );
    const header = text.split('\n\n')[0];
    expect(header.length).toBeLessThanOrEqual(EMBEDDING_HEADER_MAX_TOKENS);
    expect(header).toMatch(/^file: \.\.\.\/.*\/file\.ts$/);
  });
});

describe('hashEmbeddingText', () => {
  it('changes when only the file changes: same code, different vector', () => {
    const a = buildEmbeddingText(
      { filePath: 'a.ts', symbolName: 'f', content: 'f() {}' },
      countChars,
    );
    const b = buildEmbeddingText(
      { filePath: 'b.ts', symbolName: 'f', content: 'f() {}' },
      countChars,
    );
    expect(hashEmbeddingText(a)).not.toBe(hashEmbeddingText(b));
    expect(hashEmbeddingText(a)).toBe(hashEmbeddingText(a));
  });
});
