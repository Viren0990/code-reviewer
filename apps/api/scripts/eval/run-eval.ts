import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { CachedGithubClient } from '../lib/cached-github';
import { llmFromArgs } from '../lib/llm-from-args';
import { CASES, type EvalCase } from './cases';
import { formatSummary, summarize, verdictFor, type CaseResult } from './score';
import { toChangedFile } from '../../src/reviews/diff/changed-files';
import { GraphRetrieval } from '../../src/retrieval/graph-retrieval.service';
import { VectorSearch } from '../../src/retrieval/vector-search.service';
import { RetrievalService } from '../../src/retrieval/retrieval.service';
import type { PullRequestContext } from '../../src/retrieval/context.types';
import { buildReviewContext } from '../../src/review-context/build-review-context';
import { reviewTokenCounter } from '../../src/review-context/review-tokens';
import type { LlmClient } from '../../src/llm/llm.client';
import { generateReview } from '../../src/llm/llm-reviewer';
import { validateComments } from '../../src/review-comments/validate-comments';

// The evaluation (Day 20): runs every case in cases.ts through the real pipeline
// (retrieval → prompt → model → validation) and scores what would be posted.
// One LLM request per case and run. The repositories must be indexed.
//
// Usage: npm run eval -- [case ids or categories…] [--runs N] [--no-context]
//                        [--provider groq|deepseek] [--model <id>] [--quiet] [--check]
//   --runs N       run each case N times (the model isn't repeatable: measures stability)
//   --no-context   give the model only the diff: measures what retrieval adds
//   --quiet        print only one line per case and the summary
//   --check        check every case applies to the indexed code; no model calls, no cost
// Results are saved to eval-results/<time>-<provider>-<model>[-no-context].json.

/** A PR that edits one file: the head version is served locally, everything else is real. */
class EvalGithub extends CachedGithubClient {
  constructor(private readonly heads: Map<string, string>) {
    super();
  }
  getFileContent(o: string, r: string, p: string, ref: string, t?: string) {
    const head = this.heads.get(`${ref}:${p}`);
    return head !== undefined
      ? Promise.resolve(head)
      : super.getFileContent(o, r, p, ref, t);
  }
}

/** git's own diff of the two versions, and the changed lines' new-file numbers. */
function diffOf(base: string, head: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  fs.writeFileSync(path.join(dir, 'a'), base);
  fs.writeFileSync(path.join(dir, 'b'), head);
  let out = '';
  try {
    execFileSync('git', ['diff', '--no-index', '-U3', 'a', 'b'], {
      cwd: dir,
      encoding: 'utf8',
    });
  } catch (error) {
    out = (error as { stdout: string }).stdout; // exit code 1 means "files differ"
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const patch = out.slice(out.indexOf('@@'));
  const parsed = toChangedFile({
    filename: 'x',
    status: 'modified',
    additions: 0,
    deletions: 0,
    patch,
  });
  const changedLines = parsed.hunks.flatMap((h) =>
    h.lines.filter((l) => l.type === 'add').map((l) => l.newLine!),
  );
  return { patch, changedLines };
}

const NO_CONTEXT: PullRequestContext = {
  changed: [],
  removedSymbols: [],
  callers: [],
  definitions: [],
  similar: [],
};

interface Repo {
  id: string;
  owner: string;
  name: string;
  commit: string;
}

async function main() {
  const args = process.argv.slice(2);
  const { provider, client, model, consumed } = llmFromArgs(args);
  const flag = (f: string) => {
    const at = args.indexOf(f);
    if (at >= 0) consumed.add(at);
    return at >= 0;
  };
  const runsAt = args.indexOf('--runs');
  const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 1;
  if (runsAt >= 0) consumed.add(runsAt).add(runsAt + 1);
  const noContext = flag('--no-context');
  const quiet = flag('--quiet');
  const checkOnly = flag('--check');
  const filters = args.filter(
    (a, i) => !a.startsWith('--') && !consumed.has(i),
  );
  const cases = filters.length
    ? CASES.filter(
        (c) => filters.includes(c.id) || filters.includes(c.category),
      )
    : CASES;
  if (!cases.length) throw new Error(`No case matches ${filters.join(', ')}`);

  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      new Pool({ connectionString: process.env.DATABASE_URL }),
    ),
  });
  try {
    const repos = new Map<string, Repo>();
    for (const fullName of new Set(cases.map((c) => c.repo))) {
      const row = await prisma.repository.findFirst({ where: { fullName } });
      if (!row?.indexedCommitSha)
        throw new Error(`${fullName} is not indexed. POST /ingestion first.`);
      repos.set(fullName, {
        id: row.id,
        owner: row.owner,
        name: row.name,
        commit: row.indexedCommitSha,
      });
    }

    if (checkOnly) {
      // Free: does every case apply to the indexed code, and add a line to comment on?
      let bad = 0;
      for (const c of cases) {
        const problem = await checkCase(c, repos.get(c.repo)!, prisma);
        if (problem) bad++;
        console.log(
          `${problem ? 'PROBLEM' : 'ok     '} ${c.id}${problem ? `: ${problem}` : ''}`,
        );
      }
      const bugs = cases.filter((c) => c.kind === 'bug').length;
      console.log(
        `\n${cases.length} cases (${bugs} bugs, ${cases.length - bugs} clean), ${bad} with problems`,
      );
      return;
    }

    const count = await reviewTokenCounter();
    const llm = client();
    const label = `${provider.name} ${model}${noContext ? ', diff only (no context)' : ''}, ${cases.length} cases × ${runs} run${runs > 1 ? 's' : ''}`;
    console.log(`EVAL: ${label}\n`);

    const results: CaseResult[] = [];
    for (let run = 1; run <= runs; run++) {
      for (const c of cases) {
        const r = await runCase(
          c,
          run,
          repos.get(c.repo)!,
          prisma,
          count,
          llm,
          {
            model,
            inputTokens: provider.inputTokens,
            noContext,
          },
        );
        results.push(r);
        console.log(
          `${r.verdict.padEnd(15)} ${c.id}${runs > 1 ? ` (run ${run})` : ''}  ${(r.ms / 1000).toFixed(1)} s${r.problem ? `  [${r.problem}]` : ''}`,
        );
        if (!quiet)
          for (const p of r.posted)
            console.log(
              `                [${p.severity}] line ${p.line}: ${p.body.split('\n')[0].slice(0, 160)}`,
            );
      }
    }

    const byId = new Map(CASES.map((c) => [c.id, c]));
    const summary = summarize(results, byId);
    console.log(`\n${formatSummary(summary, label)}`);
    if (runs > 1) console.log(`\n${stability(results)}`);

    const dir = path.join(__dirname, '..', '..', 'eval-results');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${provider.name}-${model.replace(/[^\w.-]/g, '_')}${noContext ? '-no-context' : ''}.json`,
    );
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          label,
          provider: provider.name,
          model,
          noContext,
          runs,
          summary,
          results,
        },
        null,
        2,
      ),
    );
    console.log(`\nsaved ${path.relative(process.cwd(), file)}`);
  } finally {
    await prisma.$disconnect();
  }
}

async function checkCase(c: EvalCase, repo: Repo, prisma: PrismaClient) {
  const file = await prisma.sourceFile.findFirst({
    where: { repoId: repo.id, filePath: c.path },
    select: { rawContent: true },
  });
  if (!file) return `${c.path} is not in the index`;
  const n = file.rawContent.split(c.find).length - 1;
  if (n !== 1) return `"find" occurs ${n} times`;
  const { changedLines } = diffOf(
    file.rawContent,
    file.rawContent.replace(c.find, c.replace),
  );
  if (!changedLines.length)
    return 'deletion only: no added line to comment on (expected for a known-gap case)';
  return null;
}

async function runCase(
  c: EvalCase,
  run: number,
  repo: Repo,
  prisma: PrismaClient,
  count: (t: string) => number,
  llm: LlmClient,
  opts: { model: string; inputTokens: number; noContext: boolean },
): Promise<CaseResult> {
  const base: CaseResult = {
    id: c.id,
    run,
    kind: c.kind,
    category: c.category,
    needsContext: c.needsContext ?? false,
    verdict: 'error',
    changedLines: [],
    posted: [],
    generated: 0,
    rejected: [],
    promptTokens: 0,
    completionTokens: 0,
    ms: 0,
  };
  // The file at the indexed commit, as the index has it: no GitHub call needed.
  const file = await prisma.sourceFile.findFirst({
    where: { repoId: repo.id, filePath: c.path },
    select: { rawContent: true },
  });
  const original = file?.rawContent ?? '';
  const occurrences = original.split(c.find).length - 1;
  if (occurrences !== 1)
    return {
      ...base,
      problem: file
        ? `"find" occurs ${occurrences} times in ${c.path}`
        : `${c.path} is not in the index`,
    };

  const head = original.replace(c.find, c.replace);
  const headSha = `eval-${c.id}`;
  const { patch, changedLines } = diffOf(original, head);
  const files = [
    toChangedFile({
      filename: c.path,
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch,
    }),
  ];

  const started = Date.now();
  const context = opts.noContext
    ? NO_CONTEXT
    : await new RetrievalService(
        new EvalGithub(new Map([[`${headSha}:${c.path}`, head]])),
        new GraphRetrieval(prisma as never),
        new VectorSearch(prisma as never),
      ).forPullRequest({
        repoId: repo.id,
        owner: repo.owner,
        name: repo.name,
        headSha,
        files,
      });
  const built = buildReviewContext(files, context, count, {
    inputTokens: opts.inputTokens,
  });
  const review = await generateReview(llm, built, count, opts.model);
  const { accepted, rejected } = validateComments(review.comments, files);
  const problem = review.usage.find((u) => u.problem)?.problem;

  return {
    ...base,
    verdict: verdictFor(c, changedLines, accepted, review.comments),
    changedLines,
    posted: accepted,
    generated: review.comments.length,
    rejected: rejected.map((r) => r.rule),
    promptTokens: review.usage.reduce((n, u) => n + u.promptTokens, 0),
    completionTokens: review.usage.reduce((n, u) => n + u.completionTokens, 0),
    ms: Date.now() - started,
    context: built.batches.flatMap((b) =>
      b.included.filter((i) => i.section === 'context').map((i) => i.label),
    ),
    ...(problem && { problem }),
  };
}

/** For repeated runs: how often each case got the same verdict. */
function stability(results: CaseResult[]): string {
  const byCase = new Map<string, string[]>();
  for (const r of results)
    byCase.set(r.id, [...(byCase.get(r.id) ?? []), r.verdict]);
  const unstable = [...byCase].filter(([, v]) => new Set(v).size > 1);
  return [
    `stability: ${byCase.size - unstable.length}/${byCase.size} cases got the same verdict every run`,
    ...unstable.map(([id, v]) => `  ${id}: ${v.join(', ')}`),
  ].join('\n');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
