import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMinified } from './crawler.util';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '__fixtures__', name), 'utf8');

describe('isMinified', () => {
  it('flags real minified code (the first 3 KB of lodash.min.js)', () => {
    expect(isMinified(fixture('lodash.min.js.txt'))).toBe(true);
  });

  it('keeps a source file whose doc comment is one long paragraph (ky HTTPError.ts, a Day 13 bug)', () => {
    const source = fixture('ky-HTTPError.ts.txt');
    expect(
      Math.max(...source.split('\n').map((l) => l.length)),
    ).toBeGreaterThan(1000);
    expect(isMinified(source)).toBe(false);
  });

  it('keeps ordinary code', () => {
    expect(
      isMinified('export function add(a, b) {\n  return a + b;\n}\n'),
    ).toBe(false);
  });

  it('flags one dense long line, and a file of dense long-ish lines', () => {
    expect(isMinified(`var a=1;${'x=a+1;'.repeat(300)}`)).toBe(true);
    expect(
      isMinified(
        Array.from({ length: 5 }, () => 'a=1;b=2;'.repeat(40)).join('\n'),
      ),
    ).toBe(true);
  });
});
