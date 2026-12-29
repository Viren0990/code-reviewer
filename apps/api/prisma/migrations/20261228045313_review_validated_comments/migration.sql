-- Prisma generated DROP INDEX "code_chunks_embedding_hnsw_idx" here (it can't declare HNSW): removed, see decision 014.

-- AlterTable
ALTER TABLE "pull_request_reviews" ADD COLUMN     "rejected_comments" JSONB,
ADD COLUMN     "review_comments" JSONB;
