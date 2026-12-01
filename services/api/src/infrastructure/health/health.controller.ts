import { Controller, Get, UseFilters, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Public } from '@common/decorators/public.decorator';

import { HealthFilter } from './health.filter';
import { Readiness } from './readiness';

import type { HealthCheckResult } from '@nestjs/terminus';

/** The two probes (ops/health.md §1). Not a part of the API: no version, no line, no metric. */
@ApiExcludeController()
@Public()
@UseFilters(HealthFilter)
@Controller({ path: 'health', version: VERSION_NEUTRAL })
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
