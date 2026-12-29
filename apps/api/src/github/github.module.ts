import { Module } from '@nestjs/common';
import { GithubAppAuth } from './github-app-auth.service';
import { GithubClient } from './github.client';

@Module({
  providers: [GithubClient, GithubAppAuth],
  exports: [GithubClient, GithubAppAuth],
})
export class GithubModule {}
