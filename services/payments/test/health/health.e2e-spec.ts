// The probes of the service (HLT-011, HLT-013, HLT-014, HLT-016).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DatabaseCheck } from '@infra/health/database.check';
import { ShutdownState } from '@infra/lifecycle/shutdown-state';

import { TestPsp } from '../doubles/test-psp';
import { createWorkerApp, type WorkerApp } from '../helpers/worker-app';

let service: WorkerApp;
beforeAll(async () => {
  service = await createWorkerApp(new TestPsp());
});
afterAll(() => service.close());

describe('the probes', () => {
  it('say it is alive, and ready with its database and its consumers (HLT-011)', async () => {
    expect(await service.probe('/health/live')).toEqual({ status: 200, body: { status: 'ok' } });
    expect(await service.probe('/health/ready')).toMatchObject({
      status: 200,
      body: { details: { process: {}, database: { status: 'up' }, broker: { status: 'up' } } },
    });
  });

  it('are all there is: no other path is served (HLT-016)', async () => {
    expect((await service.probe('/')).status).toBe(404);
    expect((await service.probe('/health')).status).toBe(404);
  });

  it('say it is alive and not ready when its database does not answer (HLT-013)', async () => {
    const database = service.get(DatabaseCheck);
    const check = database.check.bind(database);
    database.check = () => Promise.reject(new Error('gone'));
    try {
      expect(await service.probe('/health/ready')).toMatchObject({
        status: 503,
        body: { error: { database: { status: 'down' } } },
      });
      expect((await service.probe('/health/live')).status).toBe(200);
    } finally {
      database.check = check;
    }
    expect((await service.probe('/health/ready')).status).toBe(200);
    expect(service.logs().filter((line) => line.level === 'error')).toEqual([]);
  });

  // last: there is no way back
  it('say it is alive and not ready once it has been told to stop (HLT-014)', async () => {
    service.get(ShutdownState).begin();

    expect((await service.probe('/health/ready')).status).toBe(503);
    expect((await service.probe('/health/live')).status).toBe(200);
  });
});
