import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';

import { IDLE_SNAPSHOT_QUEUE } from '@null-void/shared';

import { SnapshotsService } from './snapshots.service';
import { IdleSnapshotsWorker } from './idle-snapshots.worker';

import { DatabaseModule } from '../../core/database/database.module';
import { AppConfigModule } from '../../core/app-config/app-config.module';
import { QueueRedisModule } from '../../core/queue-redis/queue-redis.module';
import { BinaryEncodingModule } from '../../core/binary-encoding/binary-encoding.module';

@Module({
  imports: [
    QueueRedisModule,
    DatabaseModule,
    AppConfigModule,
    BinaryEncodingModule,
    BullModule.registerQueue({ name: IDLE_SNAPSHOT_QUEUE }),
  ],
  providers: [SnapshotsService, IdleSnapshotsWorker],
})
export class SnapshotsModule {}
