import { Test, TestingModule } from '@nestjs/testing';
import { IngestionController } from './ingestion.controller';
import { IngestionService } from './ingestion.service';

// PrismaService imports @nestjs/config, which is ESM-only and can't be loaded by
// Jest's CommonJS runtime. The specs provide a mock anyway, so stub the module.
jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

describe('IngestionController', () => {
  let controller: IngestionController;
  const ingestionService = { ingest: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [IngestionController],
      providers: [{ provide: IngestionService, useValue: ingestionService }],
    }).compile();

    controller = module.get<IngestionController>(IngestionController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes only the URL (and optional installation) to IngestionService', async () => {
    const result = { id: 'repo-1', status: 'QUEUED' };
    ingestionService.ingest.mockResolvedValue(result);

    await expect(
      controller.ingest({ url: 'https://github.com/owner/repo' }),
    ).resolves.toEqual(result);
    expect(ingestionService.ingest).toHaveBeenCalledWith(
      'https://github.com/owner/repo',
      undefined,
    );
  });
});
