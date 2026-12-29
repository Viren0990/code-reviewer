import path from "node:path";
import { Parser, Language, Query } from "web-tree-sitter";

export type GrammarId = "typescript" | "tsx" | "javascript" | "python";

interface GrammarConfig {
    wasmModule: string;
    querySource: string;
    referenceQuerySource: string;
}

export interface LoadedGrammar {
    id: GrammarId,
    language: Language,
    query: Query,
    /** Every capture is a reference (`@ref`); see references.ts for what gets filtered out. */
    referenceQuery: Query
}

// Capture names map to ChunkKind in chunker.ts: definition.function → FUNCTION,
// definition.class → CLASS, definition.type → TYPE. Methods are not queried:
// the chunker finds them by walking a class body, and only when the class is
// too big to be one chunk.
const TYPESCRIPT_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(generator_function_declaration name: (identifier) @name) @definition.function
(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: [(arrow_function) (function_expression)])) @definition.function
(class_declaration name: (type_identifier) @name) @definition.class
(abstract_class_declaration name: (type_identifier) @name) @definition.class
(interface_declaration name: (type_identifier) @name) @definition.type
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.type
`;
 
const JAVASCRIPT_QUERY = `
(function_declaration name: (identifier) @name) @definition.function
(generator_function_declaration name: (identifier) @name) @definition.function
[
  (lexical_declaration
    (variable_declarator
      name: (identifier) @name
      value: [(arrow_function) (function_expression)]))
  (variable_declaration
    (variable_declarator
      name: (identifier) @name
      value: [(arrow_function) (function_expression)]))
] @definition.function
(class_declaration name: (identifier) @name) @definition.class
`;
 
const PYTHON_QUERY = `
(function_definition name: (identifier) @name) @definition.function
(class_definition name: (identifier) @name) @definition.class
`;

// Reference queries: the names a piece of code *uses*. Calls (`foo()`, `obj.foo()`),
// constructors (`new Foo()`), types (`x: Foo`), decorators (`@Foo()`), JSX components
// (`<Foo />`), and any PascalCase or CONSTANT_CASE identifier, which catches classes
// passed as values (`providers: [FooService]`), enums (`Kind.FUNCTION`) and constants.
// Plain lowercase identifiers are left out: they are almost always local variables.
// `this.#foo()` is a private_property_identifier, not a property_identifier: without its
// own pattern, calls to private methods were invisible (found on Day 13).
const JS_COMMON_REFERENCES = `
(call_expression function: (identifier) @ref)
(call_expression function: (member_expression property: (property_identifier) @ref))
(call_expression function: (member_expression property: (private_property_identifier) @ref))
(new_expression constructor: (identifier) @ref)
(new_expression constructor: (member_expression property: (property_identifier) @ref))
(decorator (identifier) @ref)
((identifier) @ref (#match? @ref "^[A-Z]"))
`;

const TYPESCRIPT_REFERENCES = `${JS_COMMON_REFERENCES}
(type_identifier) @ref
`;

// Only the TSX and JavaScript grammars have JSX nodes; the plain TypeScript grammar
// would reject a query that names them.
const JSX_REFERENCES = `
(jsx_opening_element name: (identifier) @ref)
(jsx_self_closing_element name: (identifier) @ref)
`;

const PYTHON_REFERENCES = `
(call function: (identifier) @ref)
(call function: (attribute attribute: (identifier) @ref))
(decorator (identifier) @ref)
(type (identifier) @ref)
((identifier) @ref (#match? @ref "^[A-Z]"))
`;

export const grammars: Record<GrammarId, GrammarConfig> = {
    typescript: {
        wasmModule: "tree-sitter-typescript/tree-sitter-typescript.wasm",
        querySource: TYPESCRIPT_QUERY,
        referenceQuerySource: TYPESCRIPT_REFERENCES
    },
    // The TSX grammar ships inside tree-sitter-typescript; there is no tree-sitter-tsx package.
    tsx: {
        wasmModule: "tree-sitter-typescript/tree-sitter-tsx.wasm",
        querySource: TYPESCRIPT_QUERY,
        referenceQuerySource: TYPESCRIPT_REFERENCES + JSX_REFERENCES
    },
    javascript: {
        wasmModule: "tree-sitter-javascript/tree-sitter-javascript.wasm",
        querySource: JAVASCRIPT_QUERY,
        referenceQuerySource: JS_COMMON_REFERENCES + JSX_REFERENCES
    },
    python: {
        wasmModule: "tree-sitter-python/tree-sitter-python.wasm",
        querySource: PYTHON_QUERY,
        referenceQuerySource: PYTHON_REFERENCES
    }
};

export const EXTENSIONS_TO_GRAMMAR: Record<string, GrammarId> = {
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "javascript",
    ".py": "python"
};


let initPromise: Promise<void> | null = null;

export function initTreeSitter(): Promise<void> {
  if (!initPromise) {
    initPromise = Parser.init().catch((error: unknown) => {
      initPromise = null; // allow a retry on a later call
      throw error;        // still report the failure to this caller
    });
  }
  return initPromise;
}

const grammarCache: Map<GrammarId, Promise<LoadedGrammar>> = new Map<GrammarId, Promise<LoadedGrammar>>();

async function createGrammar(grammarId: GrammarId): Promise<LoadedGrammar> {
    await initTreeSitter();

    const grammarConfig = grammars[grammarId];
    const wasmPath = require.resolve(grammarConfig.wasmModule);
    const language = await Language.load(wasmPath);
    const query = new Query(language, grammarConfig.querySource);
    const referenceQuery = new Query(language, grammarConfig.referenceQuerySource);

    return { id: grammarId, language, query, referenceQuery };
}

export function loadGrammar(grammarId: GrammarId): Promise<LoadedGrammar> {
    if (!grammarCache.has(grammarId)) {
        const grammarPromise = createGrammar(grammarId);
        grammarCache.set(grammarId, grammarPromise);
        grammarPromise.catch(() => {
            grammarCache.delete(grammarId); 
        })}
    
    return grammarCache.get(grammarId)!;
}


export function getGrammarId(filePath: string): GrammarId | undefined {
    const ext = path.extname(filePath).toLowerCase();
    return EXTENSIONS_TO_GRAMMAR[ext];
}
    

export async function loadGrammarForFile(filePath: string): Promise<LoadedGrammar | null> {
    const grammarId = getGrammarId(filePath);
    if (!grammarId) {
        return null;
    }
    return loadGrammar(grammarId);
}   