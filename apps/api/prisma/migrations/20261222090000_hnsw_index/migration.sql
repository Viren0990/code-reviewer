-- Day 14: an approximate nearest-neighbour index for cosine distance (<=>).
-- HNSW: a layered graph searched greedily from the top layer down. m = links per node,
-- ef_construction = candidate list size while building. Both are pgvector's defaults,
-- written out so the choice is visible. Prisma's schema can't declare this index type,
-- so it lives only here (see decision 013).
CREATE INDEX "code_chunks_embedding_hnsw_idx" ON "code_chunks"
  USING hnsw ("embedding" vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
