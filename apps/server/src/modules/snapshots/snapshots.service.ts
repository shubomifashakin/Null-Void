import { Injectable, Logger } from '@nestjs/common';
import { InputJsonValue } from '@prisma/client/runtime/client';

import { makeLockKey, makeRoomSnapshotCacheKey } from '@null-void/shared';

import { DAYS_1 } from '../../common/constants';
import { FnResult, makeError } from '../../types/fnResult';
import { DrawEvent } from '../../core/protos/draw_event';
import { DatabaseService } from '../../core/database/database.service';
import { AppConfigService } from '../../core/app-config/app-config.service';
import { QueueRedisService } from '../../core/queue-redis/queue-redis.service';
import { BinaryEncodingService } from '../../core/binary-encoding/binary-encoding.service';

export type IdleSnapshotJobData = { roomEventsKey: string; roomId: string };

export type IdleSnapshotResult = 'locked' | 'empty' | 'snapshotted';

@Injectable()
export class SnapshotsService {
  private readonly logger = new Logger(SnapshotsService.name);

  constructor(
    private readonly queueRedisService: QueueRedisService,
    private readonly databaseService: DatabaseService,
    private readonly binaryEncodingService: BinaryEncodingService,
    private readonly configService: AppConfigService,
  ) {}

  async snapshotIdleRoom({
    roomEventsKey,
    roomId,
  }: IdleSnapshotJobData): Promise<IdleSnapshotResult> {
    const lockKey = makeLockKey(roomEventsKey);

    const acquiredLock = await this.queueRedisService.setInCache(
      lockKey,
      'locked',
      this.configService.LOCK_TTL.data!,
      'NX',
    );

    if (!acquiredLock.success) {
      throw acquiredLock.error;
    }

    if (!acquiredLock.data) {
      this.logger.debug({
        message: `Lock already held for ${roomEventsKey}, skipping`,
      });

      return 'locked';
    }

    try {
      const pendingEvents =
        await this.queueRedisService.hGetAllFromCache<DrawEvent>(roomEventsKey);

      if (!pendingEvents.success) {
        throw pendingEvents.error;
      }

      const pendingEventIds = Object.keys(pendingEvents.data);

      if (!pendingEventIds.length) {
        this.logger.debug({
          message: `No pending events for ${roomEventsKey}`,
        });

        return 'empty';
      }

      const previousSnapshot = await this.getLatestSnapshot(roomId);

      if (!previousSnapshot.success) {
        throw previousSnapshot.error;
      }

      const mergedEvents = this.mergeSnapshotsWithPendingEvents(
        previousSnapshot.data,
        Object.values(pendingEvents.data),
      );

      const saved = await this.saveSnapshot(roomId, mergedEvents);

      if (!saved.success) {
        throw saved.error;
      }

      const deleted = await this.queueRedisService.hDeleteFieldsFromCache(
        roomEventsKey,
        pendingEventIds,
      );

      if (!deleted.success) {
        // the snapshot is saved and merging dedupes by id, so leftovers are harmless
        this.logger.warn({
          message: `Failed to clear snapshotted events for ${roomEventsKey}`,
          error: deleted.error,
        });
      }

      return 'snapshotted';
    } finally {
      const unlocked = await this.queueRedisService.deleteFromCache(lockKey);

      if (!unlocked.success) {
        this.logger.error({
          message: `Failed to release lock for ${roomEventsKey}`,
          error: unlocked.error,
        });
      }
    }
  }

  private async getLatestSnapshot(
    roomId: string,
  ): Promise<FnResult<DrawEvent[]>> {
    try {
      const cached = await this.queueRedisService.getFromCacheNoParse<Buffer>(
        makeRoomSnapshotCacheKey(roomId),
      );

      if (!cached.success) {
        return { success: false, data: null, error: cached.error };
      }

      if (cached.data) {
        const decoded = this.binaryEncodingService.decode(cached.data);

        if (!decoded.success) {
          return { success: false, data: null, error: decoded.error };
        }

        return { success: true, data: decoded.data.events || [], error: null };
      }

      const latest = await this.databaseService.snapshots.findFirst({
        where: { room_id: roomId },
        orderBy: { timestamp: 'desc' },
        select: { payload: true },
      });

      return {
        success: true,
        data: (latest?.payload as unknown as DrawEvent[]) ?? [],
        error: null,
      };
    } catch (error) {
      return { success: false, data: null, error: makeError(error) };
    }
  }

  private async saveSnapshot(
    roomId: string,
    events: DrawEvent[],
  ): Promise<FnResult<null>> {
    try {
      const timestamp = new Date();

      const encoded = this.binaryEncodingService.encode(
        events,
        timestamp.getTime(),
      );

      if (!encoded.success) {
        return { success: false, data: null, error: encoded.error };
      }

      const cached = await this.queueRedisService.setInCacheNoStringify(
        makeRoomSnapshotCacheKey(roomId),
        encoded.data,
        DAYS_1,
      );

      if (!cached.success) {
        return { success: false, data: null, error: cached.error };
      }

      await this.databaseService.snapshots.create({
        data: {
          room_id: roomId,
          payload: events as unknown as InputJsonValue,
          timestamp,
        },
      });

      return { success: true, data: null, error: null };
    } catch (error) {
      return { success: false, data: null, error: makeError(error) };
    }
  }

  private mergeSnapshotsWithPendingEvents(
    last: DrawEvent[],
    pending: DrawEvent[],
  ) {
    const seen = new Set<string>();

    return [...last, ...pending]
      .filter((event) => {
        if (seen.has(event.id)) return false;
        seen.add(event.id);
        return true;
      })
      .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  }
}
