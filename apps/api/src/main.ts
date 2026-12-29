import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, raw, urlencoded } from 'express';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EnvironmentVariables } from './env.validation';

async function bootstrap() {
  // Body parsing is set up by hand (bodyParser: false) because one route needs it different.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });

  // GitHub webhooks: keep the exact bytes (req.body is a Buffer), because the signature
  // covers them (Day 8). Registered first, so the JSON parser below skips this route.
  // GitHub caps payloads at 25 MB; a push with many commits is far over 100 kB.
  app.use('/webhooks/github', raw({ type: '*/*', limit: '25mb' }));

  // Everything else: parsed JSON, with the default 100 kB limit.
  app.use(json({ limit: '100kb' }));
  app.use(urlencoded({ extended: true, limit: '100kb' }));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strip properties not in the DTO
      forbidNonWhitelisted: true, // Throw if unknown properties are sent
      transform: true, // Auto-transform payloads to DTO instances
    }),
  );

  const configService = app.get(ConfigService<EnvironmentVariables, true>);
  const port = configService.getOrThrow('API_PORT', { infer: true });
  await app.listen(port);
}
void bootstrap();
