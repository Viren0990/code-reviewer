import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { embedQuery } from '../src/indexing/embedding/model';
import { VectorSearch } from '../src/retrieval/vector-search.service';

// Semantic search over an indexed repo (Day 6's "done when", on Day 14's index).
// Usage: npm run search -- <owner/repo> "<what you're looking for>" [k]
//   npm run search -- nestjs/nest "where are guards executed before a route handler" 5

async function main() {
  const [fullName, query, k = '10'] = process.argv.slice(2);
  if (!fullName || !query) {
    console.error('Usage: npm run search -- <owner/repo> "<query>" [k]');
    process.exit(1);
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      new Pool({ connectionString: process.env.DATABASE_URL }),
    ),
  });
  try {
    const repo = await prisma.repository.findFirst({ where: { fullName } });
    if (!repo)
      throw new Error(`${fullName} is not ingested. POST /ingestion first.`);
    if (repo.indexStatus !== 'COMPLETED')
      console.warn(
        `⚠ ${fullName} is ${repo.indexStatus}; results may be partial.`,
      );

    // The same search the reviewer uses (Day 14): the HNSW index, scoped to this repo
    // with an iterative scan. The query gets bge's search instruction; code doesn't.
    const hits = await new VectorSearch(prisma as never).similarChunks(
      repo.id,
      await embedQuery(query),
      Number(k),
    );

    for (const hit of hits) {
      const similarity = (1 - Number(hit.distance)).toFixed(3);
      console.log(
        `${similarity}  ${hit.filePath}:${hit.startLine}-${hit.endLine}  ${hit.kind} ${hit.symbolName ?? ''}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
