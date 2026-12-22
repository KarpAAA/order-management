import 'reflect-metadata';

import { lifecycleConfig, type LifecycleConfig } from '@config/configuration';

import { start } from './bootstrap';
import { WorkerModule } from './worker.module';

/** Consumers and timers. Its HTTP port serves the probes and nothing else. */
start(WorkerModule, {
  port: (app) => app.get<LifecycleConfig>(lifecycleConfig.KEY).healthPort,
});
