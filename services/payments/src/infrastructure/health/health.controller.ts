import { Controller, Get, UseFilters } from '@nestjs/common';

import { HealthFilter } from './health.filter';
import { Readiness } from './readiness';

import type { HealthCheckResult } from '@nestjs/terminus';

/** The two probes (ops/health.md §1), and the only HTTP of the service. */
@UseFilters(HealthFilter)
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: Readiness) {}

  /** The event loop turns. It asks nobody: what is down elsewhere, a restart does not repair. */
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  ready(): Promise<HealthCheckResult> {
    return this.readiness.assert();
  }
}
