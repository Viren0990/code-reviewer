import { Module } from '@nestjs/common';
import { GithubModule } from '../github/github.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { InstallationsService } from './installations.service';

/** Keeps installations and their repositories in sync with GitHub (Day 10). */
@Module({
  imports: [GithubModule, IngestionModule],
  providers: [InstallationsService],
  exports: [InstallationsService],
})
export class InstallationsModule {}
