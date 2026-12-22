import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';

import { redisConfig, type RedisConfig } from '@config/configuration';

import type { OnApplicationShutdown } from '@nestjs/common';

/**
 * The Redis client of the process for everything that is not a queue (BullMQ keeps its own
 * connections, queues.module.ts). A command fails fast instead of waiting for Redis to come
 * back: its callers are on the request path and have an answer for "Redis is down".
 */
@Injectable()
export class RedisService extends Redis implements OnApplicationShutdown {
  constructor(@Inject(redisConfig.KEY) config: RedisConfig) {
    // lazy: a process that never asks (the worker, an api without a replica) opens nothing
    super(config.url, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      commandTimeout: 500,
      // The address of a pod that is gone answers nothing, not even a refusal. Ten seconds by
      // default, and every request waits for its command meanwhile (docs/adr/0034).
      connectTimeout: 1000,
      // nor does the connection that was open to it: it is given up, and opened again
      socketTimeout: 1000,
    });
    // without a listener ioredis prints every reconnect attempt as an unhandled error event
    this.on('error', () => undefined);
  }

  onApplicationShutdown(): void {
    this.disconnect();
  }
}
