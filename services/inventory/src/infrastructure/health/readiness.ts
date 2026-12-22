import { Inject, Injectable } from '@nestjs/common';
import { HealthCheckService, HealthIndicatorService } from '@nestjs/terminus';

import { LOGGER, type Logger } from '@shared/logger/logger';

import { ShutdownState } from '../lifecycle/shutdown-state';

import { READINESS_CHECKS, type ReadinessCheck } from './readiness-check';

import type { HealthCheckResult, HealthIndicatorResult } from '@nestjs/terminus';

/** Below the timeout of the probe (k8s/components/pod-defaults): the answer is ours to give. */
export const CHECK_TIMEOUT_MS = 2000;

interface Failure {
  name: string;
  err: unknown;
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer in ${String(ms)} ms`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
}

/** Whether the process can do its work now, and one line in the log when that changes. */
@Injectable()
export class Readiness {
  private readonly log: Logger;
  private wasReady: boolean | undefined;

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService,
    private readonly state: ShutdownState,
    @Inject(READINESS_CHECKS) private readonly checks: readonly ReadinessCheck[],
    @Inject(LOGGER) logger: Logger,
  ) {
    this.log = logger.child({ context: Readiness.name });
  }

  /** Throws `ServiceUnavailableException` when it cannot. */
  async assert(): Promise<HealthCheckResult> {
    const failures: Failure[] = [];
    try {
      const result = await this.health.check([
        () => this.ofProcess(),
        ...this.checks.map((check) => () => this.run(check, failures)),
      ]);
      this.changed(true, failures);
      return result;
    } catch (err: unknown) {
      this.changed(false, failures);
      throw err;
    }
  }

  private ofProcess(): HealthIndicatorResult {
    const indicator = this.indicators.check('process');
    return this.state.draining ? indicator.down('stopping') : indicator.up();
  }

  private async run(check: ReadinessCheck, failures: Failure[]): Promise<HealthIndicatorResult> {
    const indicator = this.indicators.check(check.name);
    try {
      await within(check.check(), CHECK_TIMEOUT_MS);
      return indicator.up();
    } catch (err: unknown) {
      failures.push({ name: check.name, err });
      // not why: the text of a driver names hosts and users
      return indicator.down();
    }
  }

  private changed(ready: boolean, failures: Failure[]): void {
    const before = this.wasReady;
    this.wasReady = ready;
    // the first good answer is how every process begins, and a stop has lines of its own
    if (before === ready || this.state.draining) return;
    if (!ready) {
      const down = failures.map(({ name }) => name);
      this.log.warn({ down, err: failures[0]?.err }, 'not ready');
    } else if (before === false) {
      this.log.info({}, 'ready again');
    }
  }
}
