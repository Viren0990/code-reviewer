import { Prisma } from '@prisma/client';
import { InstallationsService, toAccountType } from './installations.service';
import type { GithubRepo } from '../github/github.client';

// These pull in @nestjs/config (ESM-only, can't load in Jest); the service gets mocks anyway.
jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));
jest.mock('../github/github-app-auth.service', () => ({
  GithubAppAuth: class GithubAppAuth {},
}));
jest.mock('../ingestion/ingestion.service', () => ({
  IngestionService: class IngestionService {},
}));

const INSTALLATION_ID = BigInt(555);
const repo = (id: number, name: string): GithubRepo => ({
  githubRepoId: BigInt(id),
  owner: 'viren',
  name,
  fullName: `viren/${name}`,
  defaultBranch: 'main',
  isPrivate: true,
});
const current = {
  githubInstallationId: INSTALLATION_ID,
  accountLogin: 'viren',
  accountType: 'User',
  repositorySelection: 'selected',
  suspendedAt: null,
};

describe('InstallationsService.sync', () => {
  const prisma = {
    installation: {
      findUnique: jest.fn(),
      deleteMany: jest.fn(),
      upsert: jest.fn(),
    },
    repository: {
      findMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
  };
  const github = {
    getInstallation: jest.fn(),
    listInstallationRepositories: jest.fn(),
  };
  const appAuth = {
    createAppJwt: jest.fn(),
    getInstallationToken: jest.fn(),
    invalidateInstallationToken: jest.fn(),
  };
  const ingestion = { enqueue: jest.fn() };
  let service: InstallationsService;

  beforeEach(() => {
    jest.resetAllMocks();
    appAuth.createAppJwt.mockReturnValue('app-jwt');
    appAuth.getInstallationToken.mockResolvedValue('ghs_token');
    github.getInstallation.mockResolvedValue(current);
    prisma.installation.upsert.mockResolvedValue({ id: 'inst-row' });
    prisma.repository.findMany.mockResolvedValue([]);
    prisma.repository.create.mockImplementation(
      ({ data }: { data: GithubRepo }) =>
        Promise.resolve({ id: `row-${data.name}`, fullName: data.fullName }),
    );
    prisma.repository.deleteMany.mockResolvedValue({ count: 0 });
    prisma.repository.delete.mockResolvedValue({});
    service = new InstallationsService(
      prisma as never,
      github as never,
      appAuth as never,
      ingestion as never,
    );
  });

  it('on a new installation: records it, creates every repo and queues each for indexing', async () => {
    github.listInstallationRepositories.mockResolvedValue([
      repo(1, 'api'),
      repo(2, 'web'),
    ]);

    const result = await service.sync(INSTALLATION_ID);

    expect(result).toMatchObject({
      status: 'synced',
      added: ['viren/api', 'viren/web'],
      linked: [],
      removed: 0,
    });
    expect(prisma.installation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { githubInstallationId: INSTALLATION_ID },
        create: expect.objectContaining({
          accountLogin: 'viren',
          accountType: 'USER',
          suspendedAt: null,
        }) as unknown,
      }),
    );
    expect(github.listInstallationRepositories).toHaveBeenCalledWith(
      'ghs_token',
    );
    expect(ingestion.enqueue).toHaveBeenCalledWith('row-api', 'viren/api');
    expect(ingestion.enqueue).toHaveBeenCalledWith('row-web', 'viren/web');
  });

  it('links a repo that was already indexed by URL, without indexing it again', async () => {
    github.listInstallationRepositories.mockResolvedValue([repo(1, 'api')]);
    prisma.repository.findMany.mockResolvedValue([
      { id: 'existing', githubRepoId: BigInt(1), installationId: null },
    ]);

    const result = await service.sync(INSTALLATION_ID);

    expect(result).toMatchObject({ added: [], linked: ['viren/api'] });
    expect(prisma.repository.update).toHaveBeenCalledWith({
      where: { id: 'existing' },
      data: expect.objectContaining({
        installationId: 'inst-row',
      }) as unknown,
    });
    expect(ingestion.enqueue).not.toHaveBeenCalled();
  });

  it('deletes repos the installation can no longer access', async () => {
    github.listInstallationRepositories.mockResolvedValue([repo(1, 'api')]);
    prisma.repository.deleteMany.mockResolvedValue({ count: 2 });

    const result = await service.sync(INSTALLATION_ID);

    expect(prisma.repository.deleteMany).toHaveBeenCalledWith({
      where: {
        installationId: 'inst-row',
        githubRepoId: { notIn: [BigInt(1)] },
      },
    });
    expect(result).toMatchObject({ removed: 2 });
  });

  it('is idempotent: a second sync of the same state adds and removes nothing', async () => {
    github.listInstallationRepositories.mockResolvedValue([repo(1, 'api')]);
    prisma.repository.findMany.mockResolvedValue([
      { id: 'row-api', githubRepoId: BigInt(1), installationId: 'inst-row' },
    ]);

    expect(await service.sync(INSTALLATION_ID)).toMatchObject({
      added: [],
      linked: [],
      removed: 0,
    });
    expect(prisma.repository.create).not.toHaveBeenCalled();
    expect(ingestion.enqueue).not.toHaveBeenCalled();
  });

  it('deletes the installation when GitHub no longer has it, even if the event said "added"', async () => {
    github.getInstallation.mockResolvedValue(null);
    prisma.installation.findUnique.mockResolvedValue({
      _count: { repositories: 3 },
    });

    const result = await service.sync(INSTALLATION_ID);

    expect(result).toEqual({
      status: 'deleted',
      githubInstallationId: '555',
      repositoriesRemoved: 3,
    });
    expect(prisma.installation.deleteMany).toHaveBeenCalledWith({
      where: { githubInstallationId: INSTALLATION_ID },
    });
    expect(appAuth.invalidateInstallationToken).toHaveBeenCalledWith(
      INSTALLATION_ID,
    );
    expect(prisma.installation.upsert).not.toHaveBeenCalled();
  });

  it('records a suspension and leaves the repos alone', async () => {
    github.getInstallation.mockResolvedValue({
      ...current,
      suspendedAt: new Date('2026-12-21T12:00:00Z'),
    });

    const result = await service.sync(INSTALLATION_ID);

    expect(result).toMatchObject({ status: 'suspended' });
    expect(prisma.installation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          suspendedAt: new Date('2026-12-21T12:00:00Z'),
        }) as unknown,
      }),
    );
    expect(appAuth.getInstallationToken).not.toHaveBeenCalled();
    expect(prisma.repository.deleteMany).not.toHaveBeenCalled();
  });

  it('lets only one of two racing syncs queue a new repo', async () => {
    github.listInstallationRepositories.mockResolvedValue([repo(1, 'api')]);
    prisma.repository.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    expect(await service.sync(INSTALLATION_ID)).toMatchObject({ added: [] });
    expect(ingestion.enqueue).not.toHaveBeenCalled();
  });

  it('removes a new repo again if it cannot be queued, so the retried event can add it', async () => {
    github.listInstallationRepositories.mockResolvedValue([repo(1, 'api')]);
    ingestion.enqueue.mockRejectedValue(new Error('Redis is down'));

    await expect(service.sync(INSTALLATION_ID)).rejects.toThrow(
      'Redis is down',
    );
    expect(prisma.repository.delete).toHaveBeenCalledWith({
      where: { id: 'row-api' },
    });
  });
});

describe('toAccountType', () => {
  it('maps GitHub account types', () => {
    expect(toAccountType('User')).toBe('USER');
    expect(toAccountType('Organization')).toBe('ORGANIZATION');
    expect(toAccountType('Enterprise')).toBe('ORGANIZATION');
  });
});
