import 'dotenv/config';
import { Pool, type PoolClient } from 'pg';

// Measures the HNSW index (Day 14). Usage:
//   npm run vector:bench -- <owner/repo> [<other owner/repo>]
// 1. which plan Postgres picks for a scoped nearest-neighbour query
// 2. with another repo given: how many rows a search scoped to the first repo returns for
//    queries that look like the other repo, with and without an iterative scan
// 3. recall@10 against exact search, and time per query, for several ef_search values

type Settings = Record<string, string>;
const K = 10;
const SQL = `SELECT id FROM code_chunks WHERE repo_id = $1 AND embedding IS NOT NULL ORDER BY embedding <=> $2::vector LIMIT $3`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function inTransaction<T>(
  settings: Settings,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [name, value] of Object.entries(settings))
      await client.query(`SET LOCAL ${name} = ${value}`);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } finally {
    client.release();
  }
}

async function nearest(
  repoId: string,
  vector: string,
  settings: Settings,
): Promise<{ ids: string[]; ms: number }> {
  return inTransaction(settings, async (client) => {
    const start = process.hrtime.bigint();
    const { rows } = await client.query<{ id: string }>(SQL, [
      repoId,
      vector,
      K,
    ]);
    return {
      ids: rows.map((r) => r.id),
      ms: Number(process.hrtime.bigint() - start) / 1e6,
    };
  });
}

async function sampleVectors(repoId: string, n: number): Promise<string[]> {
  const { rows } = await pool.query<{ v: string }>(
    `SELECT embedding::text AS v FROM code_chunks WHERE repo_id = $1 AND embedding IS NOT NULL ORDER BY md5(id::text) LIMIT $2`,
    [repoId, n],
  );
  return rows.map((r) => r.v);
}

async function repoId(fullName: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM repositories WHERE full_name = $1`,
    [fullName],
  );
  if (!rows[0]) throw new Error(`${fullName} is not indexed`);
  return rows[0].id;
}

async function main() {
  const [target, other] = process.argv.slice(2);
  if (!target)
    throw new Error(
      'Usage: npm run vector:bench -- <owner/repo> [<other owner/repo>]',
    );
  const targetId = await repoId(target);
  const { rows: sizes } = await pool.query<{ full_name: string; n: string }>(
    `SELECT r.full_name, count(*) AS n FROM code_chunks c JOIN repositories r ON r.id = c.repo_id WHERE c.embedding IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`,
  );
  console.log(
    `Embedded chunks: ${sizes.map((s) => `${s.full_name} ${s.n}`).join(', ')}\n`,
  );

  const probe = (await sampleVectors(targetId, 1))[0];
  for (const ef of ['40', '100']) {
    const plan = await inTransaction(
      { 'hnsw.ef_search': ef, 'hnsw.iterative_scan': 'relaxed_order' },
      async (client) =>
        (
          await client.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, COSTS OFF) ${SQL}`,
            [targetId, probe, K],
          )
        ).rows.map((r) => r['QUERY PLAN']),
    );
    const scan = plan
      .find((line) => /Scan/.test(line))
      ?.trim()
      .replace(/ \(actual.*/, '');
    console.log(
      `1. ef_search=${ef}: ${scan} (${plan.find((line) => /Execution/.test(line))?.trim()})`,
    );
  }

  if (other) {
    const lookalikes = await sampleVectors(await repoId(other), 20);
    const variants: Settings[] = [
      { 'hnsw.ef_search': '40' },
      { 'hnsw.ef_search': '40', 'hnsw.iterative_scan': 'relaxed_order' },
    ];
    for (const settings of variants) {
      const counts: number[] = [];
      for (const vector of lookalikes)
        counts.push((await nearest(targetId, vector, settings)).ids.length);
      const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
      console.log(
        `2. ${other}-like queries in ${target}, k=${K}, ${settings['hnsw.iterative_scan'] ? 'iterative scan' : 'plain HNSW scan'}: ` +
          `rows min ${Math.min(...counts)}, avg ${avg.toFixed(1)}, max ${Math.max(...counts)}`,
      );
    }
  }

  const queries = await sampleVectors(targetId, 50);
  const exact: Set<string>[] = [];
  let exactMs = 0;
  for (const vector of queries) {
    const result = await nearest(targetId, vector, { enable_indexscan: 'off' });
    exact.push(new Set(result.ids));
    exactMs += result.ms;
  }
  console.log(
    `3. exact search: ${(exactMs / queries.length).toFixed(2)} ms/query`,
  );
  for (const ef of ['10', '40', '100']) {
    let found = 0;
    let ms = 0;
    for (const [i, vector] of queries.entries()) {
      const result = await nearest(targetId, vector, {
        'hnsw.ef_search': ef,
        'hnsw.iterative_scan': 'relaxed_order',
      });
      found += result.ids.filter((id) => exact[i].has(id)).length;
      ms += result.ms;
    }
    console.log(
      `   ef_search=${ef}: recall@${K} ${(found / (queries.length * K)).toFixed(3)}, ${(ms / queries.length).toFixed(2)} ms/query`,
    );
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
