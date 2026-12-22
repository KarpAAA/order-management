import { describe, expect, it } from 'vitest';

import type { DatabaseConfig } from '@config/configuration';
import type { PrismaService } from '@infra/database/prisma.service';
import type { RedisService } from '@infra/redis/redis.service';
import { silentLogger } from '@shared/logger/silent-logger';

import { ReadYourWrites } from './read-your-writes';

const USER = 'user-1';
const config = { readYourWritesTtlSeconds: 60 } as DatabaseConfig;

type Answer<T> = T | Error;
const answer = <T>(value: Answer<T>): Promise<T> =>
  value instanceof Error ? Promise.reject(value) : Promise.resolve(value);

/** In-memory stand-ins for Redis and the primary; `Error` values make a call fail. */
function setup(opts: {
  marker?: Answer<string | null>;
  primaryLsn?: Answer<string>;
  redisWrite?: Error;
}) {
  const stored: { key: string; value: string; ttl: number }[] = [];
  const redis = {
    get: () => answer(opts.marker ?? null),
    set: (key: string, value: string, _mode: 'EX', ttl: number) => {
      if (opts.redisWrite) return Promise.reject(opts.redisWrite);
      stored.push({ key, value, ttl });
      return Promise.resolve('OK');
    },
  } as unknown as RedisService;
  const primary = {
    $queryRaw: () => answer(opts.primaryLsn ?? '0/0').then((lsn) => [{ lsn }]),
  } as unknown as PrismaService;
  return {
    readYourWrites: new ReadYourWrites(primary, redis, config, silentLogger),
    stored,
  };
}

describe('ReadYourWrites.replicaReadOf (RPL-002, RPL-006)', () => {
  it('lets a user with no marker read the replica as it is', async () => {
    const { readYourWrites } = setup({ marker: null });

    expect(await readYourWrites.replicaReadOf(USER)).toEqual({});
  });

  it('lets a writer read a replica that has replayed their write', async () => {
    const { readYourWrites } = setup({ marker: '4/F000060' });

    expect(await readYourWrites.replicaReadOf(USER)).toEqual({ after: '4/F000060' });
  });

  it('keeps a pinned user on the primary', async () => {
    const { readYourWrites } = setup({ marker: 'pinned' });

    expect(await readYourWrites.replicaReadOf(USER)).toBeUndefined();
  });

  it('reads the replica when Redis does not answer', async () => {
    const { readYourWrites } = setup({ marker: new Error('redis down') });

    expect(await readYourWrites.replicaReadOf(USER)).toEqual({});
  });
});

describe('ReadYourWrites.recordWrite (RPL-002, RPL-006)', () => {
  it("stores the primary's position for the user, with the configured TTL", async () => {
    const { readYourWrites, stored } = setup({ primaryLsn: '4/F000060' });

    await readYourWrites.recordWrite(USER);

    expect(stored).toEqual([{ key: `ryw:${USER}`, value: '4/F000060', ttl: 60 }]);
  });

  it('pins the user to the primary when the position cannot be read', async () => {
    const { readYourWrites, stored } = setup({ primaryLsn: new Error('primary busy') });

    await readYourWrites.recordWrite(USER);

    expect(stored).toEqual([{ key: `ryw:${USER}`, value: 'pinned', ttl: 60 }]);
  });

  it('does not fail the request when Redis refuses the marker', async () => {
    const { readYourWrites } = setup({ redisWrite: new Error('redis down') });

    await expect(readYourWrites.recordWrite(USER)).resolves.toBeUndefined();
  });
});
