import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { CachedGithubClient } from './lib/cached-github';
import { toChangedFile, summarize } from '../src/reviews/diff/changed-files';
import {
  describeValidation,
  validateComments,
} from '../src/review-comments/validate-comments';
import { GraphRetrieval } from '../src/retrieval/graph-retrieval.service';
import { VectorSearch } from '../src/retrieval/vector-search.service';
import {
  describeContext,
  RetrievalService,
} from '../src/retrieval/retrieval.service';
import type { ContextChunk } from '../src/retrieval/context.types';
import {
  buildReviewContext,
  describeReviewContext,
  type ReviewContext,
} from '../src/review-context/build-review-context';
import { reviewTokenCounter } from '../src/review-context/review-tokens';
import {
  describeGeneratedReview,
  generateReview,
} from '../src/llm/llm-reviewer';
import { llmFromArgs } from './lib/llm-from-args';

// What the reviewer would be shown for a PR (Days 13–14), without the App: anonymous
// GitHub calls, so public repos only, and ~3 + (changed files) of your 60 requests/hour.
// Responses are cached on disk (a PR at a given head never changes), so re-runs are free.
// The repo must be indexed (POST /ingestion).
// Usage: npm run review:context -- <owner/repo> <pr number> [--prompt] [--budget <input tokens>]
//   --prompt  print the prompt(s) the reviewer would get (Day 15)
//   --budget  try another input budget (default REVIEW_INPUT_TOKENS)
//   --llm     send each prompt to the LLM and print the comments (Day 16; one request per batch),
//             then what validation keeps and drops (Day 17)
//   --provider groq|deepseek (default LLM_PROVIDER); also sets the default budget
//   --model   another model of that provider

const at = (c: ContextChunk) =>
  `${c.filePath}:${c.startLine}-${c.endLine} ${c.symbolName ?? c.kind}${c.source === 'pull_request' ? ' (PR)' : ''}`;

async function main() {
  const args = process.argv.slice(2);
  const showPrompt = args.includes('--prompt');
  const useLlm = args.includes('--llm');
  const { provider, client, model, consumed } = llmFromArgs(args);
  const budgetAt = args.indexOf('--budget');
  const inputTokens =
    budgetAt >= 0 ? Number(args[budgetAt + 1]) : provider.inputTokens;
  const [fullName, number] = args.filter(
    (a, i) =>
      !a.startsWith('--') &&
      (budgetAt < 0 || i !== budgetAt + 1) &&
      !consumed.has(i),
  );
  if (!fullName || !number) {
    console.error('Usage: npm run review:context -- <owner/repo> <pr number>');
    process.exit(1);
  }
  const [owner, name] = fullName.split('/');
  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      new Pool({ connectionString: process.env.DATABASE_URL }),
    ),
  });
  try {
    const repo = await prisma.repository.findFirst({ where: { fullName } });
    if (!repo)
      throw new Error(`${fullName} is not indexed. POST /ingestion first.`);

    const github = new CachedGithubClient();
    const pr = await github.getPullRequest(owner, name, Number(number), '');
    if (!pr) throw new Error(`PR #${number} not found`);
    process.env.HEAD_FOR_CACHE = pr.headSha;
    const files = (
      await github.listPullRequestFiles(owner, name, pr.number, '')
    ).map(toChangedFile);
    console.log(
      `#${pr.number} @ ${pr.headSha.slice(0, 7)} (${pr.state}): ${JSON.stringify(summarize(files))}\n`,
    );

    const retrieval = new RetrievalService(
      github,
      new GraphRetrieval(prisma as never),
      new VectorSearch(prisma as never),
    );
    const context = await retrieval.forPullRequest({
      repoId: repo.id,
      owner,
      name,
      headSha: pr.headSha,
      files,
    });

    console.log('CHANGED');
    for (const c of context.changed)
      console.log(
        `  ${at(c)}  +${c.addedLines}  uses: ${c.referencedSymbols.join(', ')}`,
      );
    console.log('REMOVED');
    for (const r of context.removedSymbols)
      console.log(`  ${r.symbol}  (${r.filePath})`);
    console.log('CALLERS');
    for (const c of context.callers) {
      const inDiff = c.inDiff > 0 ? ` (${c.inDiff} in the diff)` : '';
      console.log(
        `  ${c.symbol}: ${c.total} found${inDiff}${c.total - c.inDiff > c.chunks.length ? `, showing ${c.chunks.length}` : ''}`,
      );
      for (const chunk of c.chunks) console.log(`    ${at(chunk)}`);
    }
    console.log('DEFINITIONS');
    for (const d of context.definitions)
      console.log(`  ${d.symbol}: ${d.chunks.map(at).join('; ')}`);
    console.log('SIMILAR');
    for (const s of context.similar) {
      console.log(`  hunk ${s.filePath}:${s.newStart}`);
      for (const c of s.chunks)
        console.log(`    ${(1 - c.distance).toFixed(3)}  ${at(c)}`);
    }
    console.log(`\n${describeContext(context)}`);

    // Day 15: rank, dedupe and fit into the budget.
    const count = await reviewTokenCounter();
    const built = buildReviewContext(files, context, count, { inputTokens });
    console.log(`\nBUDGET ${JSON.stringify(built.budget)}`);
    built.batches.forEach((b, i) => {
      console.log(
        `\nBATCH ${i + 1}/${built.batches.length}: ${b.files.join(', ')}`,
      );
      console.log(
        `  tokens ${JSON.stringify(b.tokens)} (checked: ${count(b.prompt)})`,
      );
      for (const c of b.included)
        console.log(
          `  + ${c.section === 'changed_code' ? 'changed' : c.score.toFixed(4)}  ${c.tokens}t  ${c.label}  ← ${c.reasons.join('; ')}`,
        );
      for (const c of b.dropped)
        console.log(
          `  - ${c.score.toFixed(4)}  ${c.tokens}t  ${c.label}  (${c.why})`,
        );
      for (const o of b.omitted)
        console.log(
          `  cut: ${o.lines} lines of the hunk at ${o.filePath}:${o.newStart}`,
        );
      if (showPrompt) console.log(`\n${b.prompt}`);
    });
    console.log(`\n${describeReviewContext(built)}`);

    // What the test/docs prior does: their share of the context with and without it.
    const share = (r: ReviewContext) => {
      const all = r.batches.flatMap((b) =>
        b.included.filter((c) => c.section === 'context'),
      );
      const other = all.filter((c) => c.kind !== 'source');
      const tokens = (l: typeof all) => l.reduce((n, c) => n + c.tokens, 0);
      return `${other.length}/${all.length} chunks, ${tokens(other)}/${tokens(all)} tokens are tests or docs`;
    };
    console.log(`prior on:  ${share(built)}`);
    console.log(
      `prior off: ${share(buildReviewContext(files, context, count, { inputTokens, usePrior: false }))}`,
    );

    if (useLlm) {
      const review = await generateReview(client(), built, count, model);
      console.log(`\nREVIEW by ${review.model}`);
      for (const u of review.usage) {
        console.log(
          `  batch ${u.batch}: prompt ${u.promptTokens} (we counted ${u.estimatedPromptTokens}, ${u.promptTokens - u.estimatedPromptTokens >= 0 ? '+' : ''}${u.promptTokens - u.estimatedPromptTokens}), ` +
            `output ${u.completionTokens} (reasoning ${u.reasoningTokens}), ${u.ms} ms, ${u.finishReason}${u.repaired ? ', REPAIRED' : ''}${u.problem ? `, PROBLEM: ${u.problem}` : ''}`,
        );
      }
      console.log(`\n${describeGeneratedReview(review)}`);

      const validated = validateComments(review.comments, files);
      console.log('\nTO POST');
      for (const c of validated.accepted)
        console.log(
          `\n  [${c.severity}] ${c.path}:${c.line}${c.movedFrom ? ` (moved from ${c.movedFrom})` : ''} (batch ${c.batch})\n    ${c.body.replace(/\n/g, '\n    ')}`,
        );
      console.log('\nREJECTED');
      for (const r of validated.rejected) {
        const c = r.comment as { severity?: string; body?: string };
        console.log(
          `  ${r.rule}: ${r.reason}\n    [${c.severity}] ${String(c.body).slice(0, 140)}`,
        );
      }
      console.log(`\n${describeValidation(validated)}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
