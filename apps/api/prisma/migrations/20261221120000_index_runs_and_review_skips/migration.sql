-- Day 11: one indexing run per repo at a time (a lease), plus a "run again" flag.
ALTER TABLE "repositories"
  ADD COLUMN "index_run_id" TEXT,
  ADD COLUMN "index_run_started_at" TIMESTAMPTZ(3),
  ADD COLUMN "reindex_requested" BOOLEAN NOT NULL DEFAULT false;

-- Day 12: why a review was skipped.
ALTER TABLE "pull_request_reviews" ADD COLUMN "skip_reason" TEXT;
