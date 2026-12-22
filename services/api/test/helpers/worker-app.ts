// The worker process inside the test: WorkerModule exactly as main.worker.ts boots it. It
// shares only the database, Redis and the broker with the API app of the same file, as the
// two processes do in production (api+worker).
import { ConsoleLogger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { databaseConfig } from '@config/configuration';
import { LOG_DESTINATION } from '@infra/logger/logger.module';

import { WorkerModule } from '../../src/entrypoints/worker.module';

import { registeredRoutes } from './api-app';
import { captureLogs } from './log-capture';

import type { LogLine } from './log-capture';
import type { Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

export interface WorkerApp {
  /** One request to the port of its probes. */
  http(): ReturnType<typeof request>;
  /** Every route it serves. */
  routes(): string[];
  get<T>(token: Type<T> | string | symbol): T;
  /** Every line the worker has logged so far, oldest first. */
  logs(): LogLine[];
  close(): Promise<void>;
}

export interface WorkerAppOptions {
  /** Another size of the pool of the database than the one of `.env.test`. */
  poolMax?: number;
}

export async function createWorkerApp({ poolMax }: WorkerAppOptions = {}): Promise<WorkerApp> {
  const logs = captureLogs();
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(databaseConfig.KEY)
    .useValue({ ...databaseConfig(), ...(poolMax && { poolMax }) })
    // the log of the worker goes to memory: a rejected message is an error by design, and
    // the suite provokes them
    .overrideProvider(LOG_DESTINATION)
    .useValue(logs.destination)
    // what Nest itself says, which the entrypoint hands to the same logger
    .setLogger(new ConsoleLogger({ logLevels: ['fatal'] }))
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  await app.init(); // module init + bootstrap hooks: the queue worker and the broker consumer start

  return {
    http: () => request(app.getHttpServer()),
    routes: () => registeredRoutes(app),
    get: (token) => app.get(token),
    logs: () => logs.lines(),
    close: () => app.close(),
  };
}
