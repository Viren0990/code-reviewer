import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { CachedGithubClient } from './lib/cached-github';
import { SEEDED_BUGS, type SeededBug } from './seeded-bugs';
import { toChangedFile } from '../src/reviews/diff/changed-files';
import { GraphRetrieval } from '../src/retrieval/graph-retrieval.service';
import { VectorSearch } from '../src/retrieval/vector-search.service';
import { RetrievalService } from '../src/retrieval/retrieval.service';
import { buildReviewContext } from '../src/review-context/build-review-context';
import { reviewTokenCounter } from '../src/review-context/review-tokens';
import type { LlmClient } from '../src/llm/llm.client';
import { generateReview } from '../src/llm/llm-reviewer';
import { validateComments } from '../src/review-comments/validate-comments';
import { llmFromArgs } from './lib/llm-from-args';

// Reviews fake PRs with known bugs (scripts/seeded-bugs.ts) on sindresorhus/ky, which must
// be indexed. One LLM request per scenario. Usage:
//   npm run review:seeded -- [scenario names…] [--provider groq|deepseek] [--model <id>]

const OWNER = 'sindresorhus';
const NAME = 'ky';

/** A PR that edits one file: the head version is served locally, everything else is real. */
class SeededGithub extends CachedGithubClient {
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

/** The changed lines' new-file numbers, from git's own diff. */
function diffOf(
  base: string,
  head: string,
): { patch: string; changedLines: number[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeded-'));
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
  const file = toChangedFile({
    filename: 'x',
    status: 'modified',
    additions: 0,
    deletions: 0,
    patch,
  });
  const changedLines = file.hunks.flatMap((h) =>
    h.lines.filter((l) => l.type === 'add').map((l) => l.newLine!),
  );
  return { patch, changedLines };
}

async function main() {
  const args = process.argv.slice(2);
  const { provider, client, model, consumed } = llmFromArgs(args);
  const names = args.filter((a, i) => !a.startsWith('--') && !consumed.has(i));
  const scenarios = names.length
    ? SEEDED_BUGS.filter((s) => names.includes(s.name))
    : SEEDED_BUGS;

  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      new Pool({ connectionString: process.env.DATABASE_URL }),
    ),
  });
  try {
    const repo = await prisma.repository.findFirst({
      where: { fullName: `${OWNER}/${NAME}` },
    });
    if (!repo?.indexedCommitSha)
      throw new Error(
        `${OWNER}/${NAME} is not indexed. POST /ingestion first.`,
      );
    const count = await reviewTokenCounter();
    const llm = client();
    const results: string[] = [];

    for (const bug of scenarios) {
      const result = await runOne(
        bug,
        repo.id,
        repo.indexedCommitSha,
        prisma,
        count,
        llm,
        model,
        provider.inputTokens,
      );
      results.push(result);
    }
    console.log(`\nSUMMARY (${provider.name} ${model})\n${results.join('\n')}`);
  } finally {
    await prisma.$disconnect();
  }
}

async function runOne(
  bug: SeededBug,
  repoId: string,
  commit: string,
  prisma: PrismaClient,
  count: (t: string) => number,
  llm: LlmClient,
  model: string,
  inputTokens: number,
): Promise<string> {
  const base =
    (await new CachedGithubClient().getFileContent(
      OWNER,
      NAME,
      bug.path,
      commit,
      '',
    )) ?? '';
  if (base.split(bug.find).length !== 2)
    throw new Error(
      `${bug.name}: "find" must occur exactly once in ${bug.path}`,
    );
  const head = base.replace(bug.find, bug.replace);
  const headSha = `seeded-${bug.name}`;
  const { patch, changedLines } = diffOf(base, head);
  const files = [
    toChangedFile({
      filename: bug.path,
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch,
    }),
  ];

  const github = new SeededGithub(new Map([[`${headSha}:${bug.path}`, head]]));
  const retrieval = new RetrievalService(
    github,
    new GraphRetrieval(prisma as never),
    new VectorSearch(prisma as never),
  );
  const context = await retrieval.forPullRequest({
    repoId,
    owner: OWNER,
    name: NAME,
    headSha,
    files,
  });
  const built = buildReviewContext(files, context, count, { inputTokens });
  const review = await generateReview(llm, built, count, model);
  // The verdict is on what would be posted (Day 17), not on what the model said.
  const { accepted, rejected } = validateComments(review.comments, files);

  const near = (line: number) =>
    changedLines.some((l) => Math.abs(l - line) <= 2);
  const onChange = accepted.filter((c) => c.path === bug.path && near(c.line));
  const elsewhere = accepted.filter((c) => !onChange.includes(c));
  const u = review.usage[0];
  const verdict = bug.expectFlag
    ? onChange.some((c) => c.severity !== 'suggestion')
      ? 'CAUGHT'
      : onChange.length
        ? 'caught (as suggestion)'
        : 'MISSED'
    : onChange.length
      ? 'FALSE POSITIVE'
      : 'quiet (correct)';

  console.log(
    `\n=== ${bug.name}: ${bug.what}\n    changed lines ${changedLines.join(', ')} · prompt ${u?.promptTokens} · reasoning ${u?.reasoningTokens} · ${u?.ms} ms${u?.problem ? ` · PROBLEM ${u.problem}` : ''}`,
  );
  for (const c of accepted)
    console.log(
      `  [${c.severity}] ${c.path}:${c.line}${c.movedFrom ? ` (moved from ${c.movedFrom})` : ''}${near(c.line) ? '' : ' (elsewhere)'}\n    ${c.body}`,
    );
  for (const r of rejected) console.log(`  rejected, ${r.rule}: ${r.reason}`);
  return `  ${verdict.padEnd(22)} ${bug.name}${elsewhere.length ? `  (+${elsewhere.length} elsewhere)` : ''}${rejected.length ? `  (${rejected.length} rejected)` : ''}`;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
