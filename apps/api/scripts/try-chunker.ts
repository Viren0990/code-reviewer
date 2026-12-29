import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chunkFile } from '../src/indexing/chunker/chunker';
import {
  CHAR_BUDGET,
  hasRealContent,
  splitIntoLines,
  type SizeBudget,
} from '../src/indexing/chunker/windows';
import { tokenBudget } from '../src/indexing/embedding/model';

// Usage: npm run chunk:try -- [--tokens] <file>...
//   --tokens  size chunks in real model tokens, as the indexing pipeline does (Day 6).
//             Without it, chunks are sized in characters and no model is loaded.

/** Prints a file's chunks and returns false if any chunk is over budget or any line with real content is in no chunk. */
async function tryFile(
  filePath: string,
  budget: SizeBudget,
  unit: string,
): Promise<boolean> {
  const sourceCode = readFileSync(path.resolve(filePath), 'utf-8');
  const chunks = await chunkFile(filePath, sourceCode, { budget });

  console.log(`\n== ${filePath}`);
  let overBudgetCount = 0;
  for (const chunk of chunks) {
    const name = chunk.symbolName ?? '-';
    const size = budget.measure(chunk.content);
    const isOverBudget = size > budget.max;
    if (isOverBudget) overBudgetCount++;
    const overBudget = isOverBudget ? `  ✗ over budget (> ${budget.max})` : '';
    const refs =
      chunk.referencedSymbols.length > 0
        ? `  → ${chunk.referencedSymbols.join(', ')}`
        : '';
    console.log(
      `${chunk.kind} ${name} ${chunk.startLine}-${chunk.endLine} (${size} ${unit})${overBudget}${refs}`,
    );
  }

  // Coverage: every line with real content must land in at least one chunk.
  // Punctuation-only lines (a class's closing `}`) are dropped on purpose.
  const lines = splitIntoLines(sourceCode);
  const covered = new Array<boolean>(lines.length).fill(false);
  for (const chunk of chunks) {
    for (let line = chunk.startLine; line <= chunk.endLine; line++)
      covered[line - 1] = true;
  }
  const uncovered = lines
    .map((text, i) => ({ line: i + 1, text }))
    .filter(({ line, text }) => hasRealContent(text) && !covered[line - 1]);

  for (const { line, text } of uncovered) {
    console.log(`  ✗ uncovered line ${line}: ${text.trim()}`);
  }

  // Duplication: overlap makes this a bit over 1x; ~2x means code is embedded twice.
  const embedded = chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
  const ratio = sourceCode.length > 0 ? embedded / sourceCode.length : 0;
  console.log(
    `  ${chunks.length} chunks, ${overBudgetCount} over budget, ${uncovered.length} uncovered lines, embedded/file size ${ratio.toFixed(2)}x`,
  );

  return overBudgetCount === 0 && uncovered.length === 0;
}

async function main() {
  const args = process.argv.slice(2);
  const useTokens = args.includes('--tokens');
  const filePaths = args.filter((arg) => arg !== '--tokens');
  const budget = useTokens ? await tokenBudget() : CHAR_BUDGET;
  const unit = useTokens ? 'tokens' : 'chars';

  if (filePaths.length === 0) {
    console.error('Please provide one or more file paths as arguments.');
    process.exit(1);
  }

  let allPassed = true;
  for (const filePath of filePaths) {
    allPassed = (await tryFile(filePath, budget, unit)) && allPassed;
  }

  if (!allPassed) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
