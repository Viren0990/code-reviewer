import {
    AutoTokenizer,
    pipeline,
    type FeatureExtractionPipeline,
    type PreTrainedTokenizer,
} from "@huggingface/transformers";
import { MAX_CHUNK_TOKENS } from "../chunker/chunker.config";
import type { SizeBudget } from "../chunker/windows";
import {
    EMBEDDING_DIMENSIONS,
    EMBEDDING_DTYPE,
    EMBEDDING_MODEL,
    QUERY_INSTRUCTION,
} from "./embedding.config";

// Loaded once per process and shared, like the tree-sitter grammars. The first load
// downloads the model from Hugging Face (~35 MB) and caches it on disk.
let tokenizerPromise: Promise<PreTrainedTokenizer> | null = null;
let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

function once<T>(load: () => Promise<T>, reset: () => void): Promise<T> {
    const promise = load();
    promise.catch(reset); // a failed download must not be cached forever
    return promise;
}

export function loadTokenizer(): Promise<PreTrainedTokenizer> {
    tokenizerPromise ??= once(
        () => AutoTokenizer.from_pretrained(EMBEDDING_MODEL),
        () => (tokenizerPromise = null),
    );
    return tokenizerPromise;
}

function loadExtractor(): Promise<FeatureExtractionPipeline> {
    extractorPromise ??= once(
        () => pipeline("feature-extraction", EMBEDDING_MODEL, { dtype: EMBEDDING_DTYPE }),
        () => (extractorPromise = null),
    );
    return extractorPromise;
}

/** Tokens in `text`, not counting the [CLS]/[SEP] tokens the model adds once per text. */
export async function tokenCounter(): Promise<(text: string) => number> {
    const tokenizer = await loadTokenizer();
    return (text) => tokenizer.encode(text, { add_special_tokens: false }).length;
}

/**
 * The chunker's budget in real model tokens. Newlines cost nothing: the tokenizer splits
 * on whitespace, so a text's token count is the sum of its lines' counts.
 */
export async function tokenBudget(): Promise<SizeBudget> {
    return { max: MAX_CHUNK_TOKENS, measure: await tokenCounter(), newlineCost: 0 };
}

async function embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const extractor = await loadExtractor();
    // bge uses the [CLS] token's vector ("cls" pooling), normalized so that cosine
    // similarity is a plain dot product.
    const output = await extractor(texts, { pooling: "cls", normalize: true });
    const vectors = output.tolist() as number[][];

    if (vectors[0]?.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`${EMBEDDING_MODEL} returned ${vectors[0]?.length}-dim vectors; the column is vector(${EMBEDDING_DIMENSIONS})`);
    }
    return vectors;
}

/** Vectors for code chunks (the "passages" being searched). */
export function embedPassages(texts: string[]): Promise<number[][]> {
    return embed(texts);
}

/** A vector for a search query, with the instruction prefix bge was trained with. */
export async function embedQuery(query: string): Promise<number[]> {
    const [vector] = await embed([QUERY_INSTRUCTION + query]);
    return vector;
}

/** pgvector's text format: '[0.1,0.2,…]'. Pass it as a parameter and cast with ::vector. */
export function toPgVector(vector: readonly number[]): string {
    return `[${vector.join(",")}]`;
}
