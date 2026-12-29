import type { Node, Query } from 'web-tree-sitter';

/** A name used somewhere in a file, and the 1-based line it is used on. */
export interface Reference {
  name: string;
  line: number;
}

/**
 * Names that are almost always the language or runtime, not the repo's own code.
 * Without this, "who calls `map`?" would match half the repo. Names that are as
 * often the repo's own (`get`, `add`, `update`) stay in: a false positive costs
 * one irrelevant chunk in retrieval, a false negative hides a real caller.
 */
const BUILTIN_SYMBOLS = new Set([
  // JS / TS globals and utility types
  'Array',
  'ArrayBuffer',
  'Awaited',
  'BigInt',
  'Boolean',
  'Buffer',
  'Date',
  'Error',
  'Exclude',
  'Extract',
  'Function',
  'Infinity',
  'InstanceType',
  'Intl',
  'JSON',
  'Map',
  'Math',
  'NaN',
  'NonNullable',
  'Number',
  'Object',
  'Omit',
  'Parameters',
  'Partial',
  'Pick',
  'Promise',
  'Proxy',
  'RangeError',
  'Readonly',
  'ReadonlyArray',
  'Record',
  'Reflect',
  'RegExp',
  'Required',
  'ReturnType',
  'Set',
  'String',
  'Symbol',
  'SyntaxError',
  'TypeError',
  'URL',
  'Uint8Array',
  'WeakMap',
  'WeakSet',
  'console',
  'fetch',
  'parseFloat',
  'parseInt',
  'require',
  'setInterval',
  'setTimeout',
  'clearInterval',
  'clearTimeout',
  'structuredClone',
  // Common built-in methods (called as obj.method())
  'apply',
  'bind',
  'call',
  'catch',
  'concat',
  'endsWith',
  'entries',
  'every',
  'filter',
  'find',
  'findIndex',
  'flat',
  'flatMap',
  'forEach',
  'from',
  'includes',
  'indexOf',
  'join',
  'keys',
  'log',
  'map',
  'padEnd',
  'padStart',
  'pop',
  'push',
  'reduce',
  'replace',
  'replaceAll',
  'reverse',
  'shift',
  'slice',
  'some',
  'sort',
  'splice',
  'split',
  'startsWith',
  'stringify',
  'parse',
  'then',
  'finally',
  'toLowerCase',
  'toString',
  'toUpperCase',
  'trim',
  'unshift',
  'values',
  'warn',
  'error',
  'debug',
  'info',
  'isArray',
  'resolve',
  'reject',
  'all',
  'allSettled',
  // Python built-ins
  'Exception',
  'KeyError',
  'ValueError',
  'IndexError',
  'AttributeError',
  'NotImplementedError',
  'RuntimeError',
  'StopIteration',
  'abs',
  'any',
  'append',
  'bool',
  'dict',
  'enumerate',
  'extend',
  'float',
  'format',
  'getattr',
  'hasattr',
  'int',
  'isinstance',
  'items',
  'len',
  'list',
  'max',
  'min',
  'open',
  'print',
  'range',
  'repr',
  'round',
  'self',
  'setattr',
  'sorted',
  'str',
  'sum',
  'super',
  'tuple',
  'type',
  'zip',
  'Any',
  'Dict',
  'List',
  'Optional',
  'Tuple',
  'Union',
  'Callable',
]);

/** Import lines only bring a name into scope; the chunk that *uses* it is the one that refers to it. */
const IMPORT_NODE_TYPES = new Set([
  'import_statement',
  'import_from_statement',
  'future_import_statement',
]);

function isInsideImport(node: Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (IMPORT_NODE_TYPES.has(parent.type)) return true;
  }
  return false;
}

/** JSX tags store the component in a `name` field too, but `<Foo />` uses Foo. */
const NAME_FIELD_IS_A_USE = new Set([
  'jsx_opening_element',
  'jsx_closing_element',
  'jsx_self_closing_element',
]);

/** `class Foo`, `interface Bar`: the declared name is a definition, not a reference. */
function isDeclaredName(node: Node): boolean {
  const parent = node.parent;
  if (!parent || NAME_FIELD_IS_A_USE.has(parent.type)) return false;
  return parent.childForFieldName('name')?.id === node.id;
}

/** Every reference in the tree, in document order. Call before the tree is deleted. */
export function findReferences(query: Query, root: Node): Reference[] {
  const references: Reference[] = [];
  const seen = new Set<number>(); // one node can match several patterns

  for (const capture of query.captures(root)) {
    const node = capture.node;
    if (seen.has(node.id)) continue;
    seen.add(node.id);

    const name = node.text;
    // One letter: generic type parameters (`T`, `K`) and throwaway names, never a real symbol to look up.
    if (
      name.length < 2 ||
      BUILTIN_SYMBOLS.has(name) ||
      isDeclaredName(node) ||
      isInsideImport(node)
    )
      continue;

    references.push({ name, line: node.startPosition.row + 1 });
  }
  return references;
}

/** The last part of `Class.method`: a recursive method calls itself by that name. */
function ownNames(symbolName: string | null): string[] {
  if (!symbolName) return [];
  const short = symbolName.split('.').pop()!;
  return short === symbolName ? [symbolName] : [symbolName, short];
}

/**
 * The distinct names a chunk uses, sorted. A reference belongs to a chunk when it is on one
 * of the chunk's lines *and* in its text: a minified line split into several pieces shares
 * one line number, but each piece only refers to what it contains.
 */
export function referencesForChunk(
  references: readonly Reference[],
  chunk: {
    startLine: number;
    endLine: number;
    content: string;
    symbolName: string | null;
  },
): string[] {
  const own = new Set(ownNames(chunk.symbolName));
  const names = new Set<string>();

  for (const { name, line } of references) {
    if (line < chunk.startLine || line > chunk.endLine) continue;
    if (own.has(name) || !chunk.content.includes(name)) continue;
    names.add(name);
  }
  return [...names].sort();
}
