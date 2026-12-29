import { Module } from '@nestjs/common';
import { GithubModule } from '../github/github.module';
import { GraphRetrieval } from './graph-retrieval.service';
import { RetrievalService } from './retrieval.service';
import { VectorSearch } from './vector-search.service';

/** Context for a review: the code graph (Day 13) and vector search (Day 14). */
@Module({
  imports: [GithubModule],
  providers: [RetrievalService, GraphRetrieval, VectorSearch],
  exports: [RetrievalService],
})
export class RetrievalModule {}
