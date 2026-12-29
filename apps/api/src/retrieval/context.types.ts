/** A piece of code given to the reviewer as context (Days 13–15). Lines are 1-based, inclusive. */
export interface ContextChunk {
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string | null;
  kind: string;
  content: string;
  /** Where it came from: the PR's head version, or the index of the default branch. */
  source: 'pull_request' | 'index';
}

export interface SymbolCallers {
  symbol: string;
  /** All callers found, of which `chunks` holds the first few (Day 15 decides what fits). */
  total: number;
  /** Callers that are themselves changed chunks: already in the context, so not repeated in `chunks`. */
  inDiff: number;
  chunks: ContextChunk[];
}

export interface SymbolDefinitions {
  symbol: string;
  chunks: ContextChunk[];
}

export interface SimilarChunk extends ContextChunk {
  /** Cosine distance to the hunk: 0 = same direction, 2 = opposite. */
  distance: number;
}

/** Lines of a file the index's copy shouldn't be used for: the old side of a hunk, or all of a deleted file. */
export interface ExcludedRange {
  filePath: string;
  startLine: number;
  endLine: number;
}

export interface HunkNeighbours {
  filePath: string;
  /** First new-side line of the hunk. */
  newStart: number;
  chunks: SimilarChunk[];
}

/** Everything retrieved for one review (Days 13–14). Day 15 ranks and trims it. */
export interface PullRequestContext {
  /** Head-version chunks that the diff touches. */
  changed: (ContextChunk & {
    addedLines: number;
    referencedSymbols: string[];
  })[];
  /** Symbols the base version defined and the head version doesn't. */
  removedSymbols: { filePath: string; symbol: string }[];
  /** Who uses each changed or removed symbol. */
  callers: SymbolCallers[];
  /** Where the symbols that changed code uses are defined. */
  definitions: SymbolDefinitions[];
  /** Indexed code that looks like each changed hunk (Day 14). */
  similar: HunkNeighbours[];
}
