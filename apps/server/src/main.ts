import { sdk } from './instrumentation';
import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe, VersioningType } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import cookieParser from 'cookie-parser';

import { NestExpressApplication } from '@nestjs/platform-express';

import { makeError } from '@null-void/shared';
import { AppModule } from './app.module';

import { AppLogger } from './core/logger/logger.service';
import { AppConfigService } from './core/app-config/app-config.service';
import { QueueRedisService } from './core/queue-redis/queue-redis.service';
import { RedisIoAdapter } from './core/redis-io-adapter/redis-io-adapter';
import { IdleSnapshotsWorker } from './modules/snapshots/idle-snapshots.worker';

import { PrismaKnownErrorFilter } from './common/filters/prisma-known-error.filter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    cors: {
      credentials: true,
      origin: [process.env.FRONTEND_URL!],
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    },
    bufferLogs: true,
  });

  const redisIoAdapter = new RedisIoAdapter(
    app.get(QueueRedisService),
    app,
    app.get(AppConfigService),
  );
  await redisIoAdapter.connectToRedis();

  app.useWebSocketAdapter(redisIoAdapter);

  app.useLogger(app.get(AppLogger));
  app.use(cookieParser());
  app.set('trust proxy', true);

  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: '1',
  });

  app.setGlobalPrefix('api', { exclude: ['health'] });

  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('Null Void API')
      .setDescription(
        'The api documentation for Null-Void, a website where users can draw and sketch together.',
      )
      .setVersion('1.0')
      .addCookieAuth('access_token')
      .build();

    const documentFactory = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, documentFactory);
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      stopAtFirstError: true,
      forbidNonWhitelisted: true,
    }),
  );

  app.useGlobalFilters(new PrismaKnownErrorFilter());

  const shutdown = (signal: NodeJS.Signals) => {
    void (async () => {
      const logger = new Logger('Shutdown');

      logger.log({ message: 'Shutting down', signal });

      try {
        await app.get(IdleSnapshotsWorker).worker.close();
      } catch (error) {
        logger.error({
          message: 'Failed to close the idle snapshots worker',
          error: makeError(error),
        });
      }

      try {
        await app.close();
      } catch (error) {
        logger.error({
          message: 'Failed to close the app cleanly',
          error: makeError(error),
        });
      }

      try {
        await sdk.shutdown();
      } catch (error) {
        logger.error({
          message: 'Failed to flush telemetry',
          error: makeError(error),
        });
      }

      process.kill(process.pid, signal);
    })();
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await app.listen(3000);
}
void bootstrap();
