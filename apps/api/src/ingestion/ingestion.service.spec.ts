import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IngestionService } from './ingestion.service';
import { PrismaService } from '../prisma/prisma.service';
import { GithubClient } from '../github/github.client';
import { GithubAppAuth } from '../github/github-app-auth.service';
import { IndexRuns } from '../indexing/index-runs.service';
import type { PushEvent } from './push-event';

// PrismaService imports @nestjs/config, which is ESM-only and can't be loaded by
// Jest's CommonJS runtime. The specs provide a mock anyway, so stub the module.
jest.mock('../github/github-app-auth.service', () => ({
  GithubAppAuth: class GithubAppAuth {},
}));
jest.mock('../indexing/index-runs.service', () => ({
  IndexRuns: class IndexRuns {},
}));
jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

describe('IngestionService', () => {
  let service: IngestionService;
  const indexRuns = { request: jest.fn() };
  const prisma = {
    repository: { upsert: jest.fn(), findUnique: jest.fn() },
    installation: { findUnique: jest.fn() },
  };
  const github = { getRepository: jest.fn() };
  const appAuth = { getInstallationToken: jest.fn() };

  const ghRepo = {
    githubRepoId: BigInt(12345),
    owner: 'owner',
    name: 'repo',
    fullName: 'owner/repo',
    defaultBranch: 'main',
    isPrivate: false,
  };

  beforeEach(async () => {
    jest.resetAllMocks(); // not clearAllMocks: one test's mockRejectedValue must not leak into the next

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IngestionService,
        { provide: IndexRuns, useValue: indexRuns },
        { provide: PrismaService, useValue: prisma },
        { provide: GithubClient, useValue: github },
        { provide: GithubAppAuth, useValue: appAuth },
      ],
    }).compile();

    service = module.get<IngestionService>(IngestionService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('looks the repo up on GitHub, upserts it by githubRepoId and enqueues only the UUID', async () => {
    github.getRepository.mockResolvedValue(ghRepo);
    prisma.repository.upsert.mockResolvedValue({
      id: 'repo-1',
      fullName: 'owner/repo',
      indexStatus: 'QUEUED',
    });

    await expect(
      service.ingest('https://github.com/owner/repo.git'),
    ).resolves.toEqual({
      id: 'repo-1',
      status: 'QUEUED',
    });

    expect(github.getRepository).toHaveBeenCalledWith(
      'owner',
      'repo',
      undefined,
    );
    expect(prisma.repository.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { githubRepoId: BigInt(12345) },
        create: expect.objectContaining({
          ...ghRepo,
          indexStatus: 'QUEUED',
        }) as unknown,
        update: expect.objectContaining({
          fullName: 'owner/repo',
          indexStatus: 'QUEUED',
        }) as unknown,
      }),
    );
    // Asked for by hand: a full re-index (Day 11).
    expect(indexRuns.request).toHaveBeenCalledWith('repo-1', { full: true });
  });

  it('does not queue anything when GitHub says the repo does not exist', async () => {
    github.getRepository.mockRejectedValue(new NotFoundException());

    await expect(
      service.ingest('https://github.com/nope/does-not-exist-xyz'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.repository.upsert).not.toHaveBeenCalled();
    expect(indexRuns.request).not.toHaveBeenCalled();
  });

  it('asks GitHub as the installation when one is given, so private repos work (Day 9)', async () => {
    prisma.installation.findUnique.mockResolvedValue({
      id: 'inst-1',
      githubInstallationId: BigInt(777),
    });
    appAuth.getInstallationToken.mockResolvedValue('ghs_token');
    github.getRepository.mockResolvedValue({ ...ghRepo, isPrivate: true });
    prisma.repository.upsert.mockResolvedValue({
      id: 'repo-1',
      fullName: 'owner/repo',
      indexStatus: 'QUEUED',
    });

    await service.ingest('https://github.com/owner/repo', 'inst-1');

    expect(appAuth.getInstallationToken).toHaveBeenCalledWith(BigInt(777));
    expect(github.getRepository).toHaveBeenCalledWith(
      'owner',
      'repo',
      'ghs_token',
    );
  });

  it('rejects an unknown installationId with a 400 before asking GitHub', async () => {
    prisma.installation.findUnique.mockResolvedValue(null);

    await expect(
      service.ingest(
        'https://github.com/owner/repo',
        '01928c3e-0000-7000-8000-000000000000',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(github.getRepository).not.toHaveBeenCalled();
    expect(indexRuns.request).not.toHaveBeenCalled();
  });

  it('turns an installation deleted mid-request (FK violation) into a 400', async () => {
    prisma.installation.findUnique.mockResolvedValue({
      id: 'inst-1',
      githubInstallationId: BigInt(777),
    });
    appAuth.getInstallationToken.mockResolvedValue('ghs_token');
    github.getRepository.mockResolvedValue(ghRepo);
    prisma.repository.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('FK', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );

    await expect(
      service.ingest(
        'https://github.com/owner/repo',
        '01928c3e-0000-7000-8000-000000000000',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(indexRuns.request).not.toHaveBeenCalled();
  });

  describe('handlePush (Day 11)', () => {
    const push: PushEvent = {
      githubRepoId: 12345n,
      ref: 'refs/heads/main',
      defaultBranch: 'main',
      after: 'b'.repeat(40),
      deleted: false,
    };
    const indexed = {
      id: 'repo-1',
      fullName: 'owner/repo',
      indexedCommitSha: 'a'.repeat(40),
    };

    it('queues an incremental re-index for a push to the default branch', async () => {
      prisma.repository.findUnique.mockResolvedValue(indexed);
      await expect(service.handlePush(push)).resolves.toMatch(
        /re-index queued/,
      );
      expect(prisma.repository.findUnique).toHaveBeenCalledWith({
        where: { githubRepoId: 12345n },
      });
      expect(indexRuns.request).toHaveBeenCalledWith('repo-1', {});
    });

    it.each([
      [
        'another branch',
        { ref: 'refs/heads/feature' },
        /not the default branch/,
      ],
      ['a tag', { ref: 'refs/tags/v1.0' }, /not the default branch/],
      ['a branch deletion', { deleted: true }, /branch deleted/],
    ])('ignores %s', async (_name, change, note) => {
      await expect(service.handlePush({ ...push, ...change })).resolves.toMatch(
        note,
      );
      expect(indexRuns.request).not.toHaveBeenCalled();
    });

    it('ignores a repo it has never indexed', async () => {
      prisma.repository.findUnique.mockResolvedValue(null);
      await expect(service.handlePush(push)).resolves.toMatch(/not indexed/);
      expect(indexRuns.request).not.toHaveBeenCalled();
    });

    it('ignores a push it has already indexed (a late redelivery)', async () => {
      prisma.repository.findUnique.mockResolvedValue({
        ...indexed,
        indexedCommitSha: push.after,
      });
      await expect(service.handlePush(push)).resolves.toMatch(
        /already indexed/,
      );
      expect(indexRuns.request).not.toHaveBeenCalled();
    });
  });
});
