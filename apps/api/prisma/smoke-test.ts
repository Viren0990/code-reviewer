import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';

// Run with: npm run db:smoke
async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  // Fake IDs above 2^53: they can't collide with real GitHub repos, and they prove the
  // column keeps precision a JS number would lose.
  const base = 2n ** 53n + BigInt(Date.now());
  const repoIds: string[] = [];

  try {
    await prisma.$connect();
    console.log('✅ Connected to database');

    const repoA = await prisma.repository.create({
      data: {
        githubRepoId: base,
        owner: 'smoke',
        name: 'repo-a',
        fullName: 'smoke/repo-a',
        defaultBranch: 'main',
        isPrivate: false,
      },
    });
    const repoB = await prisma.repository.create({
      data: {
        githubRepoId: base + 1n,
        owner: 'smoke',
        name: 'repo-b',
        fullName: 'smoke/repo-b',
        defaultBranch: 'main',
        isPrivate: false,
      },
    });
    repoIds.push(repoA.id, repoB.id);
    console.log('✅ Created repositories:', repoA.id, repoB.id);

    // BigInt survives the round trip without losing precision.
    if (repoA.githubRepoId !== base) {
      throw new Error(
        `githubRepoId round-trip mismatch: ${repoA.githubRepoId} !== ${base}`,
      );
    }
    console.log(
      '✅ BigInt githubRepoId round-trips exactly:',
      repoA.githubRepoId.toString(),
    );

    const file = await prisma.sourceFile.create({
      data: {
        repoId: repoA.id,
        filePath: 'src/index.ts',
        extension: '.ts',
        language: 'typescript',
        rawContent: 'console.log("hello world");',
        contentHash: 'smoke',
      },
    });
    console.log('✅ Created source file:', file.filePath);

    const chunk = await prisma.codeChunk.create({
      data: {
        repoId: repoA.id,
        fileId: file.id,
        kind: 'WINDOW',
        content: 'console.log("hello world");',
        startLine: 1,
        endLine: 1,
        contentHash: 'smoke',
      },
    });
    console.log('✅ Created chunk whose repoId matches its file:', chunk.id);

    // The composite FK (file_id, repo_id) → source_files(id, repo_id) must reject a
    // chunk that claims repo B while pointing at a file that belongs to repo A.
    try {
      await prisma.codeChunk.create({
        data: {
          repoId: repoB.id,
          fileId: file.id,
          kind: 'WINDOW',
          content: 'mismatched',
          startLine: 1,
          endLine: 1,
          contentHash: 'smoke',
        },
      });
      throw new Error(
        'Composite FK did NOT reject a chunk whose repoId differs from its file',
      );
    } catch (error) {
      if (!(
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003'
      )) {
        throw error;
      }
      console.log('✅ Composite FK rejected mismatched chunk.repoId (P2003)');
    }

    const vectorColumn = await prisma.$queryRaw<{ udt_name: string }[]>`
      SELECT udt_name FROM information_schema.columns
      WHERE table_name = 'code_chunks' AND column_name = 'embedding'
    `;
    if (vectorColumn[0]?.udt_name !== 'vector')
      throw new Error('code_chunks.embedding is not a vector column');
    console.log('✅ code_chunks.embedding is a vector column');

    const ext = await prisma.$queryRaw<{ extversion: string }[]>`
      SELECT extversion FROM pg_extension WHERE extname = 'vector'
    `;
    if (ext.length === 0)
      throw new Error('pgvector extension is not installed');
    console.log('✅ pgvector extension:', ext[0].extversion);

    // Deleting the repo must cascade to its files and chunks.
    await prisma.repository.delete({ where: { id: repoA.id } });
    const leftover =
      (await prisma.sourceFile.count({ where: { repoId: repoA.id } })) +
      (await prisma.codeChunk.count({ where: { repoId: repoA.id } }));
    if (leftover !== 0)
      throw new Error(`Cascade delete left ${leftover} rows behind`);
    console.log('✅ Cascade delete removed files and chunks');

    console.log('\n🎉 ALL CHECKS PASSED — Database is fully operational!');
  } catch (error) {
    console.error('❌ Smoke test failed:', error);
    process.exitCode = 1;
  } finally {
    await prisma.repository.deleteMany({ where: { id: { in: repoIds } } });
    await prisma.$disconnect();
    await pool.end();
  }
}

void main();
