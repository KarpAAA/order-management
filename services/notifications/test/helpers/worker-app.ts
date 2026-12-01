// The service inside the test: WorkerModule exactly as main.worker.ts boots it. Database: this
// file's copy of the template; broker: this file's vhost; mail server: the run's (test/setup/db.ts).
import { ConsoleLogger } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { LOG_DESTINATION } from '@infra/logger/logger.module';

import { WorkerModule } from '../../src/entrypoints/worker.module';

import { captureLogs } from './log-capture';

import type { LogLine } from './log-capture';
import type { Type } from '@nestjs/common';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface WorkerApp {
  /** What the port of the probes answers. */
  probe(path: string): Promise<{ status: number; body: unknown }>;
  /** A provider of the running service: for a test that calls what a timer would. */
  get<T>(token: Type<T>): T;
  /** Every line the service has logged so far, oldest first. */
  logs(): LogLine[];
  close(): Promise<void>;
}

export async function createWorkerApp(): Promise<WorkerApp> {
  const logs = captureLogs();
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    // the log of the service goes to memory: a rejected message is an error by design, and
    // the suite provokes them
    .overrideProvider(LOG_DESTINATION)
    .useValue(logs.destination)
    // what Nest itself says, which the entrypoint hands to the same logger
    .setLogger(new ConsoleLogger({ logLevels: ['fatal'] }))
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  await app.listen(0, '127.0.0.1'); // module init + bootstrap hooks: the consumer and the dispatcher start

  return {
    probe: async (path) => {
      const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${String(port)}${path}`);
      return { status: res.status, body: await res.json() };
    },
    get: (token) => app.get(token, { strict: false }),
    logs: () => logs.lines(),
    close: () => app.close(),
  };
}
