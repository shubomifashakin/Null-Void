import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, MetricsTime } from 'bullmq';

import {
  IdleSnapshotJobData,
  IdleSnapshotResult,
  SnapshotsService,
} from './snapshots.service';

import { IDLE_SNAPSHOT_QUEUE } from '@null-void/shared';

@Processor(IDLE_SNAPSHOT_QUEUE, {
  name: 'idle-snapshots-worker',
  concurrency: 5,
  limiter: { max: 10, duration: 2000 },
  removeOnComplete: { count: 0 },
  removeOnFail: { count: 20 },
  metrics: { maxDataPoints: MetricsTime.ONE_HOUR },
})
export class IdleSnapshotsWorker extends WorkerHost {
  private readonly logger = new Logger(IdleSnapshotsWorker.name);

  constructor(private readonly snapshotsService: SnapshotsService) {
    super();
  }

  async process(job: Job<IdleSnapshotJobData>): Promise<IdleSnapshotResult> {
    if (!job.data?.roomEventsKey || !job.data?.roomId) {
      throw new Error('Invalid job data');
    }

    const result = await this.snapshotsService.snapshotIdleRoom(job.data);

    this.logger.debug({
      message: `Idle snapshot job ${job.id} finished: ${result}`,
    });

    return result;
  }

  @OnWorkerEvent('ready')
  onReady() {
    this.logger.log({ message: 'Idle snapshots worker is ready' });
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<IdleSnapshotJobData> | undefined, error: Error) {
    this.logger.error({
      message: 'Idle snapshot job failed',
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      error,
    });
  }

  @OnWorkerEvent('error')
  onError(error: Error) {
    this.logger.error({ message: 'Idle snapshots worker error', error });
  }
}
