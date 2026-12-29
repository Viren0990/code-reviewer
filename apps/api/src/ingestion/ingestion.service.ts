import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { GithubClient, parseGithubRepoUrl } from '../github/github.client';
import { GithubAppAuth } from '../github/github-app-auth.service';
import { IndexRuns } from '../indexing/index-runs.service';
import type { PushEvent } from './push-event';

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly indexRuns: IndexRuns,
    private readonly prisma: PrismaService,
    private readonly github: GithubClient,
    private readonly appAuth: GithubAppAuth,
  ) {}

  /** POST /ingestion: index a repo by URL, optionally as part of an App installation. */
  async ingest(url: string, installationId?: string) {
    const { owner, repo: repoName } = parseGithubRepoUrl(url);

    // With an installation, ask GitHub as that installation (Day 9): private repos work,
    // and the rate limit is the installation's, not the anonymous 60/hour.
    const token = installationId
      ? await this.installationToken(installationId)
      : undefined;

    // The client only tells us which repo; GitHub tells us what it is.
    const gh = await this.github.getRepository(owner, repoName, token);

    // where and create share the single unique githubRepoId, so Prisma runs this as a
    // native INSERT ... ON CONFLICT — two concurrent submissions can't both insert.
    const repo = await this.prisma.repository
      .upsert({
        where: { githubRepoId: gh.githubRepoId },
        create: { ...gh, installationId, indexStatus: 'QUEUED' },
        update: {
          // Repos get renamed and transferred; refresh everything GitHub might have changed.
          owner: gh.owner,
          name: gh.name,
          fullName: gh.fullName,
          defaultBranch: gh.defaultBranch,
          isPrivate: gh.isPrivate,
          indexStatus: 'QUEUED',
          indexError: null,
          ...(installationId && { installationId }),
        },
      })
      .catch((error): never => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2003'
        ) {
          throw new BadRequestException(
            `Installation ${installationId} does not exist`,
          );
        }
        throw error;
      });

    // Asked for by hand: re-chunk everything, in case the chunker changed since last time.
    await this.enqueue(repo.id, repo.fullName, { full: true });
    return { id: repo.id, status: repo.indexStatus };
  }

  /** Queue an ingestion job for a repo row that already exists (Day 10's installation sync uses this). */
  async enqueue(
    repositoryId: string,
    fullName: string,
    options: { full?: boolean } = {},
  ): Promise<void> {
    await this.indexRuns.request(repositoryId, options);
    this.logger.log(
      `Queued ingestion job for repo: ${repositoryId} (${fullName})`,
    );
  }

  /**
   * A push (Day 11). Only the default branch is indexed: that's what PRs are reviewed
   * against. The push's commits are not used: the job clones the branch's newest commit
   * and compares content hashes, so late, duplicate and force pushes all end the same way.
   */
  async handlePush(push: PushEvent): Promise<string> {
    if (push.deleted) return 'branch deleted; ignored';
    if (push.ref !== `refs/heads/${push.defaultBranch}`)
      return `push to ${push.ref}, not the default branch; ignored`;

    const repo = await this.prisma.repository.findUnique({
      where: { githubRepoId: push.githubRepoId },
    });
    if (!repo) return 'repository not indexed; ignored';
    if (repo.indexedCommitSha === push.after)
      return `already indexed at ${push.after.slice(0, 7)}`;

    await this.enqueue(repo.id, repo.fullName);
    return `re-index queued for ${repo.fullName} (head ${push.after.slice(0, 7)})`;
  }

  private async installationToken(installationId: string): Promise<string> {
    const installation = await this.prisma.installation.findUnique({
      where: { id: installationId },
    });
    if (!installation) {
      throw new BadRequestException(
        `Installation ${installationId} does not exist`,
      );
    }
    return this.appAuth.getInstallationToken(installation.githubInstallationId);
  }
}
