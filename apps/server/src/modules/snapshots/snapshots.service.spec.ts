import { Test, TestingModule } from '@nestjs/testing';

import { SnapshotsService } from './snapshots.service';

import { BinaryEncodingService } from '../../core/binary-encoding/binary-encoding.service';
import { makeLockKey, makeRoomSnapshotCacheKey } from '@null-void/shared';

import { DatabaseService } from '../../core/database/database.service';
import { AppConfigService } from '../../core/app-config/app-config.service';
import { QueueRedisService } from '../../core/queue-redis/queue-redis.service';

const ok = <T>(data: T) => ({ success: true, data, error: null });
const fail = (message: string) => ({
  success: false,
  data: null,
  error: new Error(message),
});

const mockQueueRedisService = {
  setInCache: jest.fn(),
  hGetAllFromCache: jest.fn(),
  getFromCacheNoParse: jest.fn(),
  setInCacheNoStringify: jest.fn(),
  hDeleteFieldsFromCache: jest.fn(),
  deleteFromCache: jest.fn(),
};

const mockDatabaseService = {
  snapshots: {
    findFirst: jest.fn(),
    create: jest.fn(),
  },
};

const mockBinaryEncodingService = {
  encode: jest.fn(),
  decode: jest.fn(),
};

const mockConfigService = {
  LOCK_TTL: { success: true, data: 30 },
};

const job = { roomEventsKey: 'room:1:draw-events', roomId: 'room-1' };
const lockKey = makeLockKey(job.roomEventsKey);

const event = (id: string, timestamp: number) =>
  ({ id, timestamp: String(timestamp) }) as never;

describe('SnapshotsService', () => {
  let service: SnapshotsService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SnapshotsService,
        { provide: QueueRedisService, useValue: mockQueueRedisService },
        { provide: DatabaseService, useValue: mockDatabaseService },
        { provide: BinaryEncodingService, useValue: mockBinaryEncodingService },
        { provide: AppConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get(SnapshotsService);

    mockQueueRedisService.setInCache.mockResolvedValue(ok(true));
    mockQueueRedisService.deleteFromCache.mockResolvedValue(ok(null));
    mockQueueRedisService.getFromCacheNoParse.mockResolvedValue(ok(null));
    mockQueueRedisService.setInCacheNoStringify.mockResolvedValue(ok(true));
    mockQueueRedisService.hDeleteFieldsFromCache.mockResolvedValue(ok(null));
    mockDatabaseService.snapshots.findFirst.mockResolvedValue(null);
    mockDatabaseService.snapshots.create.mockResolvedValue({});
    mockBinaryEncodingService.encode.mockReturnValue(
      ok(Buffer.from('encoded')),
    );
  });

  it('skips the job without touching the lock if another process holds it', async () => {
    mockQueueRedisService.setInCache.mockResolvedValue(ok(false));

    await expect(service.snapshotIdleRoom(job)).resolves.toBe('locked');

    expect(mockQueueRedisService.hGetAllFromCache).not.toHaveBeenCalled();
    expect(mockQueueRedisService.deleteFromCache).not.toHaveBeenCalled();
  });

  it('throws if acquiring the lock errors', async () => {
    mockQueueRedisService.setInCache.mockResolvedValue(fail('redis down'));

    await expect(service.snapshotIdleRoom(job)).rejects.toThrow('redis down');
  });

  it('releases the lock when there are no pending events', async () => {
    mockQueueRedisService.hGetAllFromCache.mockResolvedValue(ok({}));

    await expect(service.snapshotIdleRoom(job)).resolves.toBe('empty');

    expect(mockDatabaseService.snapshots.create).not.toHaveBeenCalled();
    expect(mockQueueRedisService.deleteFromCache).toHaveBeenCalledWith(lockKey);
  });

  it('merges the db snapshot with pending events, saves it and clears only the merged events', async () => {
    mockQueueRedisService.hGetAllFromCache.mockResolvedValue(
      ok({ b: event('b', 3), c: event('c', 2) }),
    );
    mockDatabaseService.snapshots.findFirst.mockResolvedValue({
      payload: [event('a', 1), event('b', 3)],
    });

    await expect(service.snapshotIdleRoom(job)).resolves.toBe('snapshotted');

    const expected = [event('a', 1), event('c', 2), event('b', 3)];

    expect(mockBinaryEncodingService.encode).toHaveBeenCalledWith(
      expected,
      expect.any(Number),
    );
    expect(mockQueueRedisService.setInCacheNoStringify).toHaveBeenCalledWith(
      makeRoomSnapshotCacheKey(job.roomId),
      Buffer.from('encoded'),
      expect.any(Number),
    );
    expect(mockDatabaseService.snapshots.create).toHaveBeenCalledWith({
      data: {
        room_id: job.roomId,
        payload: expected,
        timestamp: expect.any(Date) as Date,
      },
    });
    expect(mockQueueRedisService.hDeleteFieldsFromCache).toHaveBeenCalledWith(
      job.roomEventsKey,
      ['b', 'c'],
    );
    expect(mockQueueRedisService.deleteFromCache).toHaveBeenCalledWith(lockKey);
  });

  it('prefers the cached snapshot over the database', async () => {
    mockQueueRedisService.hGetAllFromCache.mockResolvedValue(
      ok({ b: event('b', 2) }),
    );
    mockQueueRedisService.getFromCacheNoParse.mockResolvedValue(
      ok(Buffer.from('cached')),
    );
    mockBinaryEncodingService.decode.mockReturnValue(
      ok({ events: [event('a', 1)] }),
    );

    await service.snapshotIdleRoom(job);

    expect(mockDatabaseService.snapshots.findFirst).not.toHaveBeenCalled();
    expect(mockBinaryEncodingService.encode).toHaveBeenCalledWith(
      [event('a', 1), event('b', 2)],
      expect.any(Number),
    );
  });

  it('throws and still releases the lock if saving fails, so the retry can run', async () => {
    mockQueueRedisService.hGetAllFromCache.mockResolvedValue(
      ok({ a: event('a', 1) }),
    );
    mockDatabaseService.snapshots.create.mockRejectedValue(
      new Error('db down'),
    );

    await expect(service.snapshotIdleRoom(job)).rejects.toThrow('db down');

    expect(mockQueueRedisService.hDeleteFieldsFromCache).not.toHaveBeenCalled();
    expect(mockQueueRedisService.deleteFromCache).toHaveBeenCalledWith(lockKey);
  });
});
