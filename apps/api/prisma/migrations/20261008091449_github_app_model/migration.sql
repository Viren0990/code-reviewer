/*
  Warnings:

  - You are about to drop the `CodeChunk` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `SourceFile` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `UserRepository` table. If the table is not empty, all the data it contains will be lost.

*/
-- CreateEnum
CREATE TYPE "review_status" AS ENUM ('QUEUED', 'IN_PROGRESS', 'POSTED', 'SKIPPED', 'SUPERSEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "chunk_kind" AS ENUM ('FUNCTION', 'CLASS', 'METHOD', 'WINDOW');

-- CreateEnum
CREATE TYPE "index_status" AS ENUM ('QUEUED', 'INDEXING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "account_type" AS ENUM ('USER', 'ORGANIZATION');

-- DropForeignKey
ALTER TABLE "CodeChunk" DROP CONSTRAINT "CodeChunk_fileId_fkey";

-- DropForeignKey
ALTER TABLE "SourceFile" DROP CONSTRAINT "SourceFile_repoId_fkey";

-- DropTable
DROP TABLE "CodeChunk";

-- DropTable
DROP TABLE "SourceFile";

-- DropTable
DROP TABLE "UserRepository";

-- DropEnum
DROP TYPE "Status";

-- CreateTable
CREATE TABLE "installations" (
    "id" UUID NOT NULL,
    "github_installation_id" BIGINT NOT NULL,
    "account_login" TEXT NOT NULL,
    "account_type" "account_type" NOT NULL,
    "suspended_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "installations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repositories" (
    "id" UUID NOT NULL,
    "github_repo_id" BIGINT NOT NULL,
    "installation_id" UUID,
    "owner" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "default_branch" TEXT NOT NULL,
    "is_private" BOOLEAN NOT NULL,
    "index_status" "index_status" NOT NULL DEFAULT 'QUEUED',
    "indexed_commit_sha" TEXT,
    "last_indexed_at" TIMESTAMPTZ(3),
    "index_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "source_files" (
    "id" UUID NOT NULL,
    "repo_id" UUID NOT NULL,
    "file_path" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "language" TEXT,
    "raw_content" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "source_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "code_chunks" (
    "id" UUID NOT NULL,
    "repo_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "symbol_name" TEXT,
    "content" TEXT NOT NULL,
    "kind" "chunk_kind" NOT NULL,
    "language" TEXT,
    "referenced_symbols" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "start_line" INTEGER NOT NULL,
    "end_line" INTEGER NOT NULL,
    "content_hash" TEXT NOT NULL,
    "embedding" vector(384),

    CONSTRAINT "code_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pull_request_reviews" (
    "id" UUID NOT NULL,
    "repo_id" UUID NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "head_sha" TEXT NOT NULL,
    "status" "review_status" NOT NULL DEFAULT 'QUEUED',
    "comments_posted" INTEGER NOT NULL DEFAULT 0,
    "github_review_id" BIGINT,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "pull_request_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "installations_github_installation_id_key" ON "installations"("github_installation_id");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_github_repo_id_key" ON "repositories"("github_repo_id");

-- CreateIndex
CREATE INDEX "repositories_installation_id_idx" ON "repositories"("installation_id");

-- CreateIndex
CREATE UNIQUE INDEX "source_files_repo_id_file_path_key" ON "source_files"("repo_id", "file_path");

-- CreateIndex
CREATE UNIQUE INDEX "source_files_id_repo_id_key" ON "source_files"("id", "repo_id");

-- CreateIndex
CREATE INDEX "code_chunks_file_id_idx" ON "code_chunks"("file_id");

-- CreateIndex
CREATE INDEX "code_chunks_repo_id_symbol_name_idx" ON "code_chunks"("repo_id", "symbol_name");

-- CreateIndex
CREATE UNIQUE INDEX "pull_request_reviews_repo_id_pr_number_head_sha_key" ON "pull_request_reviews"("repo_id", "pr_number", "head_sha");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_deliveries_delivery_id_key" ON "webhook_deliveries"("delivery_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_received_at_idx" ON "webhook_deliveries"("received_at");

-- AddForeignKey
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_files" ADD CONSTRAINT "source_files_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "code_chunks" ADD CONSTRAINT "code_chunks_file_id_repo_id_fkey" FOREIGN KEY ("file_id", "repo_id") REFERENCES "source_files"("id", "repo_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pull_request_reviews" ADD CONSTRAINT "pull_request_reviews_repo_id_fkey" FOREIGN KEY ("repo_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
