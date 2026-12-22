import { Inject, Injectable } from '@nestjs/common';

import { databaseConfig, type DatabaseConfig } from '@config/configuration';
import { PrismaService } from '@infra/database/prisma.service';
import type { ReplicaRead } from '@infra/database/read-source';
import { RedisService } from '@infra/redis/redis.service';
import { LOGGER, type Logger } from '@shared/logger/logger';

/** Stored when the primary's position could not be read: the writer stays on the primary. */
const PINNED = 'pinned';

const markerKey = (userId: string) => `ryw:${userId}`;

/**
 * Read-your-writes on an asynchronous replica (docs/adr/0009-read-replica-routing.md).
 *
 * After a write the primary's WAL position (LSN) is stored for the writer, with a TTL. Their
 * reads carry it to the replica, which serves one only when it has replayed up to it; the
 * primary serves it otherwise. The replica is asked in the transaction of the read
 * (tenant-scope.extension.ts, docs/adr/0033). A user with no marker has written nothing lately
 * and reads any replica.
 */
@Injectable()
export class ReadYourWrites {
  private readonly log: Logger;

  constructor(
    private readonly primary: PrismaService,
    private readonly redis: RedisService,
    @Inject(databaseConfig.KEY) private readonly config: DatabaseConfig,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.log = logger.child({ context: ReadYourWrites.name });
  }

  /** Never throws: a write that succeeded must not fail on its marker. */
  async recordWrite(userId: string): Promise<void> {
    try {
      await this.redis.set(
        markerKey(userId),
        await this.primaryPosition(),
        'EX',
        this.config.readYourWritesTtlSeconds,
      );
    } catch (error) {
      this.log.warn({ userId, err: error }, 'no write marker stored, a stale read may follow');
    }
  }

  /**
   * How `userId` may read the replica; `undefined`: not at all, the primary only. Redis not
   * answering counts as no write: a stale read is bounded harm, every read landing on the
   * primary is not.
   */
  async replicaReadOf(userId: string): Promise<ReplicaRead | undefined> {
    let position: string | null;
    try {
      position = await this.redis.get(markerKey(userId));
    } catch (error) {
      this.log.warn({ userId, err: error }, 'no write marker readable, reading the replica');
      return {};
    }
    if (position === PINNED) return undefined;
    return position === null ? {} : { after: position };
  }

  /**
   * The insert position, not the write position: it is never behind the commit record of the
   * transaction that just ended, even with `synchronous_commit = off`.
   */
  private async primaryPosition(): Promise<string> {
    try {
      const [row] = await this.primary.$queryRaw<{ lsn: string }[]>`
        SELECT pg_current_wal_insert_lsn()::text AS lsn`;
      return row?.lsn ?? PINNED;
    } catch {
      return PINNED;
    }
  }
}
