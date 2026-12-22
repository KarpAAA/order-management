import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { BrokerCheck } from './broker.check';
import { DatabaseCheck } from './database.check';
import { HealthController } from './health.controller';
import { Readiness } from './readiness';
import { READINESS_CHECKS, type ReadinessCheck } from './readiness-check';

/**
 * The probes of the process: ready with its database and its consumers, without which it has
 * nothing to do (docs/adr/0032). A copy of the module of the api, for a service of one process.
 */
@Module({
  imports: [TerminusModule.forRoot({ logger: false })],
  controllers: [HealthController],
  providers: [
    DatabaseCheck,
    BrokerCheck,
    {
      provide: READINESS_CHECKS,
      inject: [DatabaseCheck, BrokerCheck],
      useFactory: (...checks: ReadinessCheck[]) => checks,
    },
    Readiness,
  ],
})
export class HealthModule {}
