import { NestFactory } from '@nestjs/core';

import { lifecycleConfig, type LifecycleConfig } from '@config/configuration';
import { runProcess } from '@infra/lifecycle/run-process';
import { ShutdownState } from '@infra/lifecycle/shutdown-state';
import { NestLoggerAdapter } from '@infra/logger/nest-logger.adapter';
import { LOGGER, type Logger } from '@shared/logger/logger';

import type { Type } from '@nestjs/common';

/**
 * Starts the process, and ends it when it is told to (docs/adr/0032). It listens for its
 * probes and nothing else.
 */
export function start(module: Type): void {
  void runProcess(async () => {
    const app = await NestFactory.create(module, {
      bodyParser: false,
      // held until the logger of the process exists: what Nest says at boot is JSON too
      bufferLogs: true,
    });
    app.useLogger(app.get(NestLoggerAdapter));
    const { drainTimeoutMs, healthPort } = app.get<LifecycleConfig>(lifecycleConfig.KEY);
    await app.listen(healthPort);
    const log = app.get<Logger>(LOGGER);
    log.info({ context: 'Process' }, 'started');
    return { app, state: app.get(ShutdownState), log, drainTimeoutMs };
  });
}
