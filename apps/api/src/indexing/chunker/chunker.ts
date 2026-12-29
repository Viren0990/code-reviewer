import { Logger } from "@nestjs/common";
import { ChunkKind } from "@prisma/client";
import { Parser, type Node } from "web-tree-sitter";
import { loadGrammarForFile, type LoadedGrammar } from "./languages";
import { findReferences, referencesForChunk, type Reference } from "./references";
import {
    CHAR_BUDGET,
    chunkRange,
    chunkUncovered,
    chunkWholeFile,
    findUncoveredRanges,
    hasRealContent,
    measureRange,
    splitIntoLines,
    type Chunk,
    type LineRange,
    type WindowOptions,
} from "./windows";

const logger = new Logger("Chunker");

export interface FileChunk extends Chunk {
    filePath: string;
    /** Names of the functions, classes, types and constants this chunk uses (Day 4). */
    referencedSymbols: string[];
}

/** What one parse of a file yields. Plain data: the tree is deleted before this is returned. */
interface FileAnalysis {
    definitions: Definition[];
    references: Reference[];
}

/** Plain data only: never hold on to a Node, it points at freed memory after tree.delete(). */
interface Definition extends LineRange {
    name: string | null;
    kind: ChunkKind;
}

const KIND_BY_CAPTURE: Record<string, ChunkKind> = {
    "definition.function": ChunkKind.FUNCTION,
    "definition.class": ChunkKind.CLASS,
    "definition.type": ChunkKind.TYPE,
};

/** A definition inside one of these is chunked as part of it, not on its own. */
const DEFINITION_NODE_TYPES = new Set([
    // TypeScript / JavaScript
    "function_declaration",
    "generator_function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
    "class",
    // Python
    "function_definition",
    "class_definition",
]);

/** Parents that belong to the definition they wrap: `export …`, Python's `@decorator\ndef …`. */
const WRAPPER_NODE_TYPES = new Set(["export_statement", "decorated_definition"]);

/** Siblings directly above a definition that belong to it: doc comments, TS method decorators. */
const LEADING_NODE_TYPES = new Set(["comment", "decorator"]);

function hasDefinitionAncestor(node: Node): boolean {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (DEFINITION_NODE_TYPES.has(parent.type)) return true;
    }
    return false;
}

/** The node's lines, extended up over its export/decorators and an adjoining doc comment. */
function definitionRange(node: Node): LineRange {
    let outer = node;
    while (outer.parent && WRAPPER_NODE_TYPES.has(outer.parent.type)) {
        outer = outer.parent;
    }

    let first = outer;
    let previous = first.previousNamedSibling;
    while (
        previous &&
        LEADING_NODE_TYPES.has(previous.type) &&
        previous.endPosition.row >= first.startPosition.row - 1 &&
        !isTrailingComment(previous)
    ) {
        first = previous;
        previous = first.previousNamedSibling;
    }

    return {
        startLine: first.startPosition.row + 1,
        endLine: outer.endPosition.row + 1,
    };
}

/** `foo(); // note` — the comment belongs to foo(), not to whatever comes next. */
function isTrailingComment(node: Node): boolean {
    const before = node.previousNamedSibling;
    return node.type === "comment" && before !== null && before.endPosition.row === node.startPosition.row;
}

/**
 * Definitions can share a line (`function a(){} function b(){}`, minified code), and
 * ranges are whole lines. The shared line goes to the first one; a later one keeps only
 * its lines after it, or is dropped when it has none. Without this, each definition
 * on a minified line claims the whole line and the line is chunked once per definition.
 */
function claimLines(range: LineRange, lastEndLine: number): LineRange | null {
    if (range.endLine <= lastEndLine) return null;
    return { startLine: Math.max(range.startLine, lastEndLine + 1), endLine: range.endLine };
}

/** METHOD definitions for each method directly in the class body, named `Class.method`. */
function methodDefinitions(classNode: Node, className: string | null, classRange: LineRange): Definition[] {
    const body = classNode.childForFieldName("body");
    if (!body) return [];

    const methods: Definition[] = [];
    let lastEndLine = classRange.startLine - 1;
    for (const member of body.namedChildren) {
        if (!member) continue;
        const method =
            member.type === "decorated_definition" ? member.childForFieldName("definition") : member;
        if (!method || (method.type !== "method_definition" && method.type !== "function_definition")) {
            continue;
        }

        const range = claimLines(definitionRange(method), lastEndLine);
        if (!range) continue;
        lastEndLine = range.endLine;

        const methodName = method.childForFieldName("name")?.text ?? null;
        methods.push({
            name: className && methodName ? `${className}.${methodName}` : methodName,
            kind: ChunkKind.METHOD,
            ...range,
        });
    }
    return methods;
}

/**
 * CLASS definitions for a split class's own lines (decorators, `class X {`, fields),
 * so the class name is still findable. A leftover that is only `}` is dropped.
 */
function classRemainderDefinitions(
    lines: readonly string[],
    classRange: LineRange,
    className: string | null,
    methods: readonly LineRange[],
): Definition[] {
    const outsideClass: LineRange[] = [
        { startLine: 1, endLine: classRange.startLine - 1 },
        { startLine: classRange.endLine + 1, endLine: lines.length },
    ];

    return findUncoveredRanges(lines, [...outsideClass, ...methods])
        .filter((range) => hasRealContent(lines.slice(range.startLine - 1, range.endLine).join("\n")))
        .map((range) => ({ name: className, kind: ChunkKind.CLASS, ...range }));
}

function analyzeFile(
    grammar: LoadedGrammar,
    source: string,
    lines: readonly string[],
    options: WindowOptions,
): FileAnalysis | null {
    const budget = options.budget ?? CHAR_BUDGET;
    const parser = new Parser();
    parser.setLanguage(grammar.language);
    const tree = parser.parse(source);

    try {
        if (!tree) {
            return null;
        }

        const definitions: Definition[] = [];
        const seen = new Set<number>(); // `const a = () => 1, b = () => 2;` matches the same declaration twice
        let lastEndLine = 0; // matches arrive in document order

        for (const match of grammar.query.matches(tree.rootNode)) {
            const capture = match.captures.find((c) => c.name.startsWith("definition."));
            if (!capture || seen.has(capture.node.id)) continue;
            seen.add(capture.node.id);

            const node = capture.node;
            if (hasDefinitionAncestor(node)) continue;

            const kind = KIND_BY_CAPTURE[capture.name];
            if (!kind) {
                throw new Error(`Unknown capture "${capture.name}" in the ${grammar.id} query`);
            }

            const name = match.captures.find((c) => c.name === "name")?.node.text ?? null;
            const range = claimLines(definitionRange(node), lastEndLine);
            if (!range) continue;
            lastEndLine = range.endLine;

            if (kind === ChunkKind.CLASS && measureRange(lines, range, budget) > budget.max) {
                // Too big for one chunk: chunk its methods instead, plus a CLASS
                // chunk for the leftover class lines (header, fields).
                const methods = methodDefinitions(node, name, range);
                if (methods.length > 0) {
                    definitions.push(...methods, ...classRemainderDefinitions(lines, range, name, methods));
                    continue;
                }
            }

            definitions.push({ name, kind, ...range });
        }

        return { definitions, references: findReferences(grammar.referenceQuery, tree.rootNode) };

    } finally {
        tree?.delete();
        parser.delete();
    }
}

/** Never throws for a bad grammar or parse: the file falls back to plain windows instead. */
async function analyzeFileOrFallback(
    filePath: string,
    source: string,
    lines: readonly string[],
    options: WindowOptions,
): Promise<FileAnalysis | null> {
    try {
        const grammar = await loadGrammarForFile(filePath);
        return grammar ? analyzeFile(grammar, source, lines, options) : null;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(`Falling back to windows for ${filePath}: ${reason}`);
        return null;
    }
}

/**
 * Splits one file into chunks. Pure: no database, no network. Pass a token budget
 * (see indexing/embedding/tokenizer.ts) to size chunks in the embedding model's
 * tokens; the default counts characters.
 */
export async function chunkFile(
    filePath: string,
    source: string,
    options: WindowOptions = {},
): Promise<FileChunk[]> {
    const lines = splitIntoLines(source);
    const analysis = await analyzeFileOrFallback(filePath, source, lines, options);

    let chunks: Chunk[];

    if (analysis == null) {
        chunks = chunkWholeFile(source, options);
    } else {
        const definitionChunks = analysis.definitions.flatMap((def) =>
            chunkRange(lines, def, def.name, def.kind, options),
        );

        const leftoverChunks = chunkUncovered(lines, analysis.definitions, options);

        chunks = [...definitionChunks, ...leftoverChunks];
    }

    const references = analysis?.references ?? [];
    return chunks
        .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
        .map((chunk) => ({ ...chunk, filePath, referencedSymbols: referencesForChunk(references, chunk) }));
}
