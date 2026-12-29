import { createHash } from "node:crypto";
import { EMBEDDING_HEADER_MAX_TOKENS } from "./embedding.config";

export interface EmbeddableChunk {
    filePath: string;
    symbolName: string | null;
    content: string;
}

/**
 * A header naming the file, and the symbol when there is one, so the vector carries where
 * the code lives: "the update method of the ingestion processor" can match even if the code
 * never spells out "ingestion". Long paths lose their leading folders until the header
 * fits its token budget; the end of a path is the informative part.
 */
function header(chunk: EmbeddableChunk, countTokens: (text: string) => number): string {
    const symbol = chunk.symbolName ? `\nsymbol: ${chunk.symbolName}` : "";
    const parts = chunk.filePath.split("/");

    for (let first = 0; first < parts.length; first++) {
        const shown = (first > 0 ? ".../" : "") + parts.slice(first).join("/");
        const text = `file: ${shown}${symbol}`;
        if (countTokens(text) <= EMBEDDING_HEADER_MAX_TOKENS) return text;
    }
    return `file: ${parts[parts.length - 1]}`; // only an absurdly long symbol name gets here
}

/** Exactly the text the model embeds for a chunk: header, blank line, code. */
export function buildEmbeddingText(chunk: EmbeddableChunk, countTokens: (text: string) => number): string {
    return `${header(chunk, countTokens)}\n\n${chunk.content}`;
}

/**
 * The chunk's content_hash: a hash of the exact embedded text, header included. Same hash
 * ⇒ same vector, so a later re-index can reuse an embedding instead of recomputing it
 * (Day 11). Hashing only the code would be wrong: moving a function to another file
 * changes its header, and so its vector.
 */
export function hashEmbeddingText(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}
