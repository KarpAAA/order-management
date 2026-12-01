// The client of Redis on the request path (CCH-007): it leaves a connection that went silent, as
// one does to a node that lost its power, and nobody waits minutes for TCP to notice.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RedisService } from '@infra/redis/redis.service';

import { cuttable, type CuttableUrl } from '../helpers/cut';

let way: CuttableUrl;
let redis: RedisService;

beforeAll(async () => {
  way = await cuttable(process.env.REDIS_URL ?? '');
  redis = new RedisService({ url: way.url, queuePrefix: 'unused' });
});
afterAll(async () => {
  redis.disconnect();
  await way.close();
});

describe('CCH-007 a connection that went silent', () => {
  it('is given up within seconds, and another is opened', async () => {
    expect(await redis.ping()).toBe('PONG');

    way.silence();
    await expect(redis.ping()).rejects.toThrow('timed out');

    await expect.poll(() => redis.ping().catch(() => 'no answer'), { timeout: 4000 }).toBe('PONG');
  });
});
