import {
  batchFileIds,
  buildIndexingFlow,
  BYTES_PER_BATCH,
  CHUNK_FILES_JOB,
  EMBED_CHUNKS_JOB,
  EMBEDDING_QUEUE,
  FILES_PER_BATCH,
  FINALIZE_INDEX_JOB,
  INDEXING_QUEUE,
  type FileBatchJobData,
} from './indexing-flow';

const files = (count: number, size = 100) =>
  Array.from({ length: count }, (_, i) => ({ id: `f${i}`, size }));

describe('batchFileIds', () => {
  it('caps a batch by file count', () => {
    const batches = batchFileIds(files(FILES_PER_BATCH * 2 + 1));
    expect(batches.map((b) => b.length)).toEqual([
      FILES_PER_BATCH,
      FILES_PER_BATCH,
      1,
    ]);
  });

  it('caps a batch by bytes, but never leaves a big file out', () => {
    const batches = batchFileIds([
      { id: 'a', size: BYTES_PER_BATCH * 0.6 },
      { id: 'b', size: BYTES_PER_BATCH * 0.6 },
      { id: 'huge', size: BYTES_PER_BATCH * 3 },
    ]);
    expect(batches).toEqual([['a'], ['b'], ['huge']]);
  });
});

describe('buildIndexingFlow', () => {
  it('puts one embed job per batch under finalize, each waiting on its own chunk job', () => {
    const flow = buildIndexingFlow(
      'repo-1',
      '7@1700',
      'abc123',
      files(FILES_PER_BATCH + 1),
    );

    expect(flow).toMatchObject({
      name: FINALIZE_INDEX_JOB,
      queueName: INDEXING_QUEUE,
      data: { repositoryId: 'repo-1', runId: '7@1700', commitSha: 'abc123' },
    });
    expect(flow.children).toHaveLength(2);
    for (const embed of flow.children!) {
      expect(embed).toMatchObject({
        name: EMBED_CHUNKS_JOB,
        queueName: EMBEDDING_QUEUE,
      });
      expect(embed.opts?.failParentOnFailure).toBe(true);
      expect(embed.children).toHaveLength(1);
      expect(embed.children![0]).toMatchObject({
        name: CHUNK_FILES_JOB,
        queueName: INDEXING_QUEUE,
        data: embed.data as FileBatchJobData,
      });
      expect(embed.children![0].opts?.failParentOnFailure).toBe(true);
    }
    expect(
      flow.children!.flatMap((c) => (c.data as FileBatchJobData).fileIds),
    ).toHaveLength(FILES_PER_BATCH + 1);
  });

  it('carries only IDs in job data, so it survives JSON.stringify', () => {
    const flow = buildIndexingFlow('repo-1', '7@1700', 'abc123', files(3));
    expect(() => JSON.stringify(flow)).not.toThrow();
    expect(
      Object.keys(flow.children![0].data as FileBatchJobData).sort(),
    ).toEqual(['fileIds', 'repositoryId', 'runId']);
  });

  it('still finalizes a repo with no source files', () => {
    const flow = buildIndexingFlow('repo-1', '7@1700', 'abc123', []);
    expect(flow.name).toBe(FINALIZE_INDEX_JOB);
    expect(flow.children).toEqual([]);
  });
});
