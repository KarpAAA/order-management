import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { RedisModule } from '../redis/redis.module';

import { HealthController } from './health.controller';
import { Readiness } from './readiness';
import { READINESS_CHECKS, type ReadinessCheck } from './readiness-check';

import type { DynamicModule, Type } from '@nestjs/common';

/**
 * The probes of a process. Its entrypoint module names what the process cannot work without,
 * and nothing more: what is down for one copy is down for all of them, and a check too many
 * turns a part that is missing into an API that is gone (docs/adr/0032).
 */
@Module({})
export class HealthModule {
  static requiring(...checks: Type<ReadinessCheck>[]): DynamicModule {
    return {
      module: HealthModule,
      // the client of Redis is lazy: a process that does not check it opens nothing
      imports: [TerminusModule.forRoot({ logger: false }), RedisModule],
      controllers: [HealthController],
      providers: [
        ...checks,
        {
          provide: READINESS_CHECKS,
          inject: checks,
          useFactory: (...made: ReadinessCheck[]) => made,
        },
        Readiness,
      ],
    };
  }
}
