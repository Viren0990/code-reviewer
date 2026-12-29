import { Injectable, Logger } from '@nestjs/common';
import { AccountType, Prisma } from '@prisma/client';
import { GithubAppAuth } from '../github/github-app-auth.service';
import { GithubClient, type GithubRepo } from '../github/github.client';
import { IngestionService } from '../ingestion/ingestion.service';
import { PrismaService } from '../prisma/prisma.service';

export type SyncResult =
  | {
      status: 'deleted';
      githubInstallationId: string;
      repositoriesRemoved: number;
    }
  | { status: 'suspended'; githubInstallationId: string; accountLogin: string }
  | {
      status: 'synced';
      githubInstallationId: string;
      accountLogin: string;
      /** New repos, now queued for indexing. */
      added: string[];
      /** Repos we already had (e.g. ingested by URL), now linked to this installation. */
      linked: string[];
      /** Repos the installation lost access to, deleted with their files and chunks. */
      removed: number;
    };

/** GitHub's account types → ours. Enterprise installs behave like organizations here. */
export function toAccountType(githubType: string): AccountType {
  return githubType === 'User' ? AccountType.USER : AccountType.ORGANIZATION;
}

/**
 * Keeps `installations` and `repositories` in line with GitHub (Day 10, decision 010).
 *
 * Webhooks can arrive late, twice, or out of order ("repos added" before "installed",
 * a retried "added" after "uninstalled"). So events aren't replayed one by one. Every
 * installation event triggers sync(), which asks GitHub for the installation's *current*
 * state and makes the database match. Run it any number of times, in any order: the result
 * is the same. (Edge-triggered: react to each change. Level-triggered: converge on the
 * current state. This is the second.)
 */
@Injectable()
export class InstallationsService {
  private readonly logger = new Logger(InstallationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GithubClient,
    private readonly appAuth: GithubAppAuth,
    private readonly ingestion: IngestionService,
  ) {}

  async sync(githubInstallationId: bigint): Promise<SyncResult> {
    const id = githubInstallationId.toString();
    const current = await this.github.getInstallation(
      githubInstallationId,
      this.appAuth.createAppJwt(),
    );

    // 1. Gone on GitHub (uninstalled): delete it here. The foreign keys cascade to its
    //    repositories, their files and chunks, and reviews.
    if (!current) {
      this.appAuth.invalidateInstallationToken(githubInstallationId);
      const installation = await this.prisma.installation.findUnique({
        where: { githubInstallationId },
        select: { _count: { select: { repositories: true } } },
      });
      await this.prisma.installation.deleteMany({
        where: { githubInstallationId },
      });
      const repositoriesRemoved = installation?._count.repositories ?? 0;
      this.logger.log(
        `Installation ${id} no longer exists; deleted it and ${repositoriesRemoved} repositories`,
      );
      return {
        status: 'deleted',
        githubInstallationId: id,
        repositoriesRemoved,
      };
    }

    // 2. Exists: record it as it is now (account renames, suspension included).
    const fields = {
      accountLogin: current.accountLogin,
      accountType: toAccountType(current.accountType),
      suspendedAt: current.suspendedAt,
    };
    const installation = await this.prisma.installation.upsert({
      where: { githubInstallationId },
      create: { githubInstallationId, ...fields },
      update: fields,
    });

    // 3. Suspended: keep everything, do nothing. GitHub won't issue tokens until unsuspended,
    //    and the unsuspend event will sync again.
    if (current.suspendedAt) {
      this.appAuth.invalidateInstallationToken(githubInstallationId);
      this.logger.log(
        `Installation ${id} (${current.accountLogin}) is suspended; repositories kept, nothing indexed`,
      );
      return {
        status: 'suspended',
        githubInstallationId: id,
        accountLogin: current.accountLogin,
      };
    }

    // 4. Match the repositories to what the installation can access right now.
    const token = await this.appAuth.getInstallationToken(githubInstallationId);
    const repos = await this.github.listInstallationRepositories(token);
    const result = await this.syncRepositories(installation.id, repos);

    this.logger.log(
      `Synced installation ${id} (${current.accountLogin}): ${repos.length} repos, ` +
        `${result.added.length} added, ${result.linked.length} linked, ${result.removed} removed`,
    );
    return {
      status: 'synced',
      githubInstallationId: id,
      accountLogin: current.accountLogin,
      ...result,
    };
  }

  private async syncRepositories(installationId: string, repos: GithubRepo[]) {
    const repoIds = repos.map((repo) => repo.githubRepoId);
    const known = new Map(
      (
        await this.prisma.repository.findMany({
          where: { githubRepoId: { in: repoIds } },
          select: { id: true, githubRepoId: true, installationId: true },
        })
      ).map((row) => [row.githubRepoId.toString(), row]),
    );

    const added: string[] = [];
    const linked: string[] = [];

    for (const repo of repos) {
      const existing = known.get(repo.githubRepoId.toString());
      if (existing) {
        // Already indexed (by an earlier sync, or by URL before the App was installed).
        // Refresh what may have changed (renames, visibility) and link it to this
        // installation; don't re-index. Pushes keep it fresh from Day 11.
        await this.prisma.repository.update({
          where: { id: existing.id },
          data: {
            owner: repo.owner,
            name: repo.name,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            isPrivate: repo.isPrivate,
            installationId,
          },
        });
        if (existing.installationId !== installationId)
          linked.push(repo.fullName);
        continue;
      }

      if (await this.createAndIngest(installationId, repo))
        added.push(repo.fullName);
    }

    // Repos of this installation that it can no longer access: removed from the
    // installation, deleted on GitHub, or transferred away. Cascades to files and chunks.
    const { count: removed } = await this.prisma.repository.deleteMany({
      where: { installationId, githubRepoId: { notIn: repoIds } },
    });

    return { added, linked, removed };
  }

  /** False if another sync created the row first; that sync queues the ingestion. */
  private async createAndIngest(
    installationId: string,
    repo: GithubRepo,
  ): Promise<boolean> {
    let row: { id: string; fullName: string };
    try {
      // create, not upsert: of two syncs racing on a new repo, the unique index lets
      // exactly one create succeed, and only that one queues an ingestion.
      row = await this.prisma.repository.create({
        data: { ...repo, installationId, indexStatus: 'QUEUED' },
        select: { id: true, fullName: true },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        return false;
      throw error;
    }

    try {
      await this.ingestion.enqueue(row.id, row.fullName);
    } catch (error) {
      // Compensate (as on Day 8): without a queued job, the row would sit at QUEUED
      // forever, and the next sync would skip it as already known. Removing it lets the
      // retried webhook job create and queue it again.
      await this.prisma.repository
        .delete({ where: { id: row.id } })
        .catch(() => undefined);
      throw error;
    }
    return true;
  }
}
