import { Injectable } from '@nestjs/common';

import { RedisService } from '../redis/redis.service';

import { ReadinessCheck } from './readiness-check';

/** The store of the queues of the worker. The api has no such check: there Redis is a cache. */
@Injectable()
export class RedisCheck extends ReadinessCheck {
  readonly name = 'redis';

  constructor(private readonly redis: RedisService) {
    super();
  }

  check(): Promise<unknown> {
    return this.redis.ping();
  }
}
