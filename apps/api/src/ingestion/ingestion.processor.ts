import { InjectFlowProducer, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { FlowProducer, Job, UnrecoverableError } from 'bullmq';
import type { Installation, Repository } from '@prisma/client';
import {
  GithubAppAuth,
  InstallationUnavailableError,
} from '../github/github-app-auth.service';
import { PrismaService } from '../prisma/prisma.service';
import * as fs from 'node:fs';
import * as git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { CrawledFile, crawlRepository } from './crawler.util';
import { errorMessage, isFinalAttempt } from '../indexing/index-failure';
import { IndexRuns, indexRunId } from '../indexing/index-runs.service';
import { INGESTION_QUEUE, type IngestJobData } from './ingestion-queue';
import { planFileSync } from './file-sync';
import {
  buildIndexingFlow,
  INDEXING_FLOW_PRODUCER,
  type SavedFile,
} from '../indexing/indexing-flow';

// Keep each INSERT well under Postgres' 65535 bind-parameter limit and avoid
// building one giant query when a repo has hundreds of MB of source.
const INSERT_BATCH_MAX_FILES = 500;
const INSERT_BATCH_MAX_BYTES = 5 * 1024 * 1024; // 5MB

interface FileSync {
  /** Files to chunk and embed: the added and changed ones. */
  toIndex: SavedFile[];
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
}

function counts({ added, changed, removed, unchanged }: FileSync) {
  return { added, changed, removed, unchanged };
}

function fileColumns(file: CrawledFile) {
  return {
    filePath: file.filePath,
    extension: file.extension,
    language: file.language,
    rawContent: file.rawContent,
    contentHash: file.contentHash,
  };
}

function batchFiles(files: CrawledFile[]): CrawledFile[][] {
  const batches: CrawledFile[][] = [];
  let current: CrawledFile[] = [];
  let currentBytes = 0;

  for (const file of files) {
    if (
      current.length > 0 &&
      (current.length >= INSERT_BATCH_MAX_FILES ||
        currentBytes + file.size > INSERT_BATCH_MAX_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(file);
    currentBytes += file.size;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

@Processor(INGESTION_QUEUE)
export class IngestionProcessor extends WorkerHost {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectFlowProducer(INDEXING_FLOW_PRODUCER)
    private readonly flowProducer: FlowProducer,
    private readonly appAuth: GithubAppAuth,
    private readonly indexRuns: IndexRuns,
  ) {
    super();
  }

  /**
   * How to authenticate the clone (Day 9). A repo of an installation is cloned with an
   * installation token, which works for private repos too. The token goes to git through
   * onAuth, never into the URL, so it can't leak into logs or index_error. A repo ingested
   * by URL without an installation is cloned anonymously, which only works if it's public.
   */
  private async cloneAuth(
    repo: Repository & { installation: Installation | null },
  ): Promise<git.AuthCallback | undefined> {
    if (!repo.installation) {
      if (repo.isPrivate) {
        // No retry can fix a missing installation.
        throw new UnrecoverableError(
          `${repo.fullName} is private and not part of any App installation`,
        );
      }
      return undefined;
    }
    if (repo.installation.suspendedAt) {
      throw new UnrecoverableError(
        `The App installation for ${repo.fullName} is suspended`,
      );
    }

    try {
      const token = await this.appAuth.getInstallationToken(
        repo.installation.githubInstallationId,
      );
      return () => ({ username: 'x-access-token', password: token });
    } catch (error) {
      if (error instanceof InstallationUnavailableError) {
        throw new UnrecoverableError(error.message);
      }
      throw error; // network trouble, rate limit: worth a retry
    }
  }

  async process(job: Job<IngestJobData>) {
    const { repositoryId, full = false } = job.data;
    const runId = indexRunId(job);
    const clonePath = `/tmp/code-reviewer-${repositoryId}`;

    const repo = await this.prisma.repository.findUnique({
      where: { id: repositoryId },
      include: { installation: true },
    });
    if (!repo) {
      // Deleted while queued (e.g. removed from the App installation, Day 10): nothing to do.
      this.logger.log(
        `Repo ${repositoryId} no longer exists; skipping ingestion`,
      );
      return { skipped: 'repository deleted' };
    }

    // One run per repo at a time (Day 11). If another run holds the repo, claim() has
    // asked it to run once more when it ends, which picks up whatever this job was for.
    const claim = await this.indexRuns.claim(repositoryId, runId);
    if (claim !== 'claimed') {
      this.logger.log(
        `Repo ${repo.fullName} ${claim === 'busy' ? 'is being indexed; a rerun is requested' : 'no longer exists'}`,
      );
      return {
        skipped:
          claim === 'busy'
            ? 'another run holds the repo'
            : 'repository deleted',
      };
    }

    this.logger.log(
      `Starting ${full ? 'full' : 'incremental'} ingestion of ${repo.fullName} (run ${runId})`,
    );
    try {
      const onAuth = await this.cloneAuth(repo);
      const repoUrl = `https://github.com/${repo.fullName}.git`;

      await job.updateProgress({
        phase: 'cloning',
        message: 'Starting clone...',
        progress: 0,
      });
      // Always the branch's newest commit, not the commit a push mentioned: a late or
      // duplicate push then still indexes the latest code.
      await git.clone({
        fs,
        http,
        dir: clonePath,
        url: repoUrl,
        depth: 1,
        singleBranch: true,
        onAuth,
      });
      const commitSha = await git.resolveRef({
        fs,
        dir: clonePath,
        ref: 'HEAD',
      });

      await job.updateProgress({
        phase: 'crawling',
        message: 'Crawling repository files...',
        progress: 30,
      });
      const crawled = await crawlRepository(clonePath);

      await job.updateProgress({
        phase: 'saving',
        message: `Comparing ${crawled.length} files...`,
        progress: 50,
      });
      const sync = await this.syncFiles(repositoryId, crawled, full);
      this.logger.log(
        `${repo.fullName} at ${commitSha.slice(0, 7)}: ${sync.added} added, ${sync.changed} changed, ` +
          `${sync.removed} removed, ${sync.unchanged} unchanged`,
      );

      if (sync.toIndex.length === 0) {
        // Nothing to chunk: the run ends here, without a flow.
        await this.indexRuns.complete(repositoryId, runId, commitSha);
        return { ...counts(sync), commitSha };
      }

      // The last step that can fail, so a retry of this job never starts a second flow.
      // finalize-index ends the run once every batch is chunked and embedded.
      const flow = await this.flowProducer.add(
        buildIndexingFlow(repositoryId, runId, commitSha, sync.toIndex),
      );
      this.logger.log(
        `Indexing flow ${flow.job.id}: ${flow.children?.length ?? 0} batches for ${sync.toIndex.length} files`,
      );
      return { ...counts(sync), commitSha, flowJobId: flow.job.id };
    } catch (error) {
      this.logger.error(
        `Ingestion failed for repo: ${repositoryId} (attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1}${isFinalAttempt(job, error) ? ', final' : ''}): ${errorMessage(error)}`,
        (error as Error)?.stack,
      );
      // During the backoff nothing is indexing, so the repo shows QUEUED (keeping the lease).
      await this.indexRuns.fail(job, repositoryId, runId, error, 'QUEUED');
      throw error;
    } finally {
      await fs.promises.rm(clonePath, { recursive: true, force: true });
    }
  }

  /**
   * Makes source_files match the clone, by path and content hash (Day 11):
   *   - same path, same hash → untouched; its chunks and embeddings stay
   *   - same path, new hash  → updated in place (same id), re-chunked
   *   - new path             → inserted, chunked
   *   - path gone            → deleted; its chunks go with it (cascade)
   * A rename is a delete plus an add: the header of every chunk names the path, so its
   * embedded text (and vector) changes anyway.
   *
   * `full` re-chunks every file (e.g. after the chunker changed); embeddings are still
   * reused wherever a chunk's text is unchanged.
   */
  private async syncFiles(
    repositoryId: string,
    crawled: CrawledFile[],
    full: boolean,
  ): Promise<FileSync> {
    const existing = await this.prisma.sourceFile.findMany({
      where: { repoId: repositoryId },
      select: { id: true, filePath: true, contentHash: true },
    });
    const plan = planFileSync(existing, crawled, full);

    if (plan.removedIds.length > 0) {
      await this.prisma.sourceFile.deleteMany({
        where: { id: { in: plan.removedIds } },
      });
    }

    const toIndex: SavedFile[] = [];
    const ids = new Map(plan.changed.map((c) => [c.file.filePath, c.id]));
    for (const batch of batchFiles(plan.changed.map((c) => c.file))) {
      await this.prisma.$transaction(
        batch.map((file) =>
          this.prisma.sourceFile.update({
            where: { id: ids.get(file.filePath)! },
            data: fileColumns(file),
          }),
        ),
      );
      toIndex.push(
        ...batch.map((file) => ({
          id: ids.get(file.filePath)!,
          size: file.size,
        })),
      );
    }

    for (const batch of batchFiles(plan.added)) {
      // createManyAndReturn: the chunk jobs need the new rows' IDs.
      const saved = await this.prisma.sourceFile.createManyAndReturn({
        select: { id: true, filePath: true },
        data: batch.map((file) => ({
          repoId: repositoryId,
          ...fileColumns(file),
        })),
      });
      const sizeByPath = new Map(
        batch.map((file) => [file.filePath, file.size]),
      );
      toIndex.push(
        ...saved.map((row) => ({
          id: row.id,
          size: sizeByPath.get(row.filePath) ?? 0,
        })),
      );
    }

    return {
      toIndex,
      added: plan.added.length,
      changed: plan.changed.length,
      removed: plan.removedIds.length,
      unchanged: plan.unchanged,
    };
  }
}
