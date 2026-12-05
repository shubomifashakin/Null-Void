import { Request } from 'express';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { BullMQOtel } from 'bullmq-otel';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { MailerModule } from './core/mailer/mailer.module';
import { LoggerModule } from './core/logger/logger.module';
import { CacheRedisModule } from './core/cache-redis/cache-redis.module';
import { QueueRedisModule } from './core/queue-redis/queue-redis.module';
import { DatabaseModule } from './core/database/database.module';
import { AppConfigModule } from './core/app-config/app-config.module';
import { AppConfigService } from './core/app-config/app-config.service';
import { CacheRedisService } from './core/cache-redis/cache-redis.service';

import { AuthModule } from './modules/auth/auth.module';
import { RoomsModule } from './modules/rooms/rooms.module';
import { HealthModule } from './modules/health/health.module';
import { AccountsModule } from './modules/accounts/accounts.module';
import { SnapshotsModule } from './modules/snapshots/snapshots.module';

import { validateConfig } from './common/utils';
import { DEFAULT_JWT_ALG } from './common/constants';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: false,
      envFilePath: '.env',
      validate(config) {
        validateConfig(config);

        return config;
      },
    }),
    AppConfigModule,
    LoggerModule,
    JwtModule.registerAsync({
      global: true,
      imports: [AppConfigModule],
      useFactory: (configService: AppConfigService) => {
        return {
          signOptions: {
            expiresIn: '10m',
            algorithm: DEFAULT_JWT_ALG,
          },
          verifyOptions: {
            algorithms: [DEFAULT_JWT_ALG],
          },
          secretOrKeyProvider() {
            return configService.JWT_PRIVATE_KEY_BASE64.data!;
          },
          secret: configService.JWT_PRIVATE_KEY_BASE64.data!,
          privateKey: configService.JWT_PRIVATE_KEY_BASE64.data!,
          publicKey: configService.JWT_PUBLIC_KEY_BASE64.data!,
        };
      },
      inject: [AppConfigService],
    }),
    BullModule.forRootAsync({
      imports: [AppConfigModule],
      inject: [AppConfigService],
      useFactory: (configService: AppConfigService) => {
        return {
          connection: {
            connectionName: 'bull',
            maxRetriesPerRequest: 3,
            url: configService.QUEUE_REDIS_URL.data!,
          },
          defaultJobOptions: {
            attempts: 4,
            delay: 1000,
            removeOnComplete: true,
            backoff: {
              jitter: 1,
              delay: 1000,
              type: 'exponential',
            },
          },
          telemetry: new BullMQOtel({
            enableMetrics: true,
            meterName: 'bullmq',
            tracerName: 'bullmq',
            version: '1.0.0',
          }),
        };
      },
    }),
    ThrottlerModule.forRootAsync({
      imports: [CacheRedisModule],
      inject: [CacheRedisService],
      useFactory: (cache: CacheRedisService) => {
        return {
          throttlers: [
            {
              ttl: 15,
              limit: 30,
              name: 'default',
            },
          ],
          errorMessage: 'Too many requests',
          generateKey: (ctx, _, throttlerName) => {
            const req = ctx.switchToHttp().getRequest<Request>();
            const key =
              req?.user?.id || req?.ip || req?.ips?.[0] || 'unknown-ip';

            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
            const route = req.route?.path || req.path;

            return `${throttlerName}:${route}:${key}`.toLowerCase();
          },

          storage: {
            async increment(key, ttl, limit, blockDuration) {
              return await cache.increment(key, ttl, limit, blockDuration);
            },
          },
        };
      },
    }),
    RoomsModule,
    SnapshotsModule,
    DatabaseModule,
    MailerModule,
    AccountsModule,
    AuthModule,
    HealthModule,
    CacheRedisModule,
    QueueRedisModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  controllers: [],
})
export class AppModule {}
