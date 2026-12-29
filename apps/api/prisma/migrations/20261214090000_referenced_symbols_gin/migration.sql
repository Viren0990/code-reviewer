-- Day 4: symbol references (decision 004).

-- Backfill, then make the column NOT NULL. "No references" is an empty array, never NULL:
-- `referenced_symbols @> ARRAY['x']` is NULL (not false) for a NULL row, which is easy to
-- get wrong in a WHERE clause. Prisma can't express NOT NULL on a list column, so this
-- step is hand-written; the schema keeps @default([]) so Prisma always writes an array.
UPDATE "code_chunks" SET "referenced_symbols" = ARRAY[]::TEXT[] WHERE "referenced_symbols" IS NULL;
ALTER TABLE "code_chunks" ALTER COLUMN "referenced_symbols" SET NOT NULL;

-- CreateIndex
-- GIN indexes each array element, so "which chunks use symbol X?"
-- (WHERE referenced_symbols @> ARRAY['X']) is an index lookup, not a scan of every chunk.
CREATE INDEX "code_chunks_referenced_symbols_idx" ON "code_chunks" USING GIN ("referenced_symbols");
