import { NestFactory } from '@nestjs/core';

import { lifecycleConfig, type LifecycleConfig } from '@config/configuration';
import { runProcess } from '@infra/lifecycle/run-process';
import { ShutdownState } from '@infra/lifecycle/shutdown-state';
import { NestLoggerAdapter } from '@infra/logger/nest-logger.adapter';
import { LOGGER, type Logger } from '@shared/logger/logger';

import type { Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

export interface ProcessOptions {
  /** Where it listens. A worker listens too, for its probes and nothing else. */
  port: (app: NestExpressApplication) => number;
  setup?: (app: NestExpressApplication) => void;
}

/** Starts a process of the service, and ends it when it is told to (docs/adr/0032). */
export function start(module: Type, { port, setup }: ProcessOptions): void {
  void runProcess(async () => {
    const app = await NestFactory.create<NestExpressApplication>(module, {
      bodyParser: false,
      // held until the logger of the process exists: what Nest says at boot is JSON too
      bufferLogs: true,
    });
    app.useLogger(app.get(NestLoggerAdapter));
    setup?.(app);
    await app.listen(port(app));
    const log = app.get<Logger>(LOGGER);
    log.info({ context: 'Process' }, 'started');
    const { drainTimeoutMs } = app.get<LifecycleConfig>(lifecycleConfig.KEY);
    return { app, state: app.get(ShutdownState), log, drainTimeoutMs };
  });
}
