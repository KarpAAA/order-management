// The probes of the two processes, and what they are not (HLT-011…014): not behind the token,
// not in the document, not in the log, not in the metrics.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DatabaseCheck } from '@infra/health/database.check';
import { ShutdownState } from '@infra/lifecycle/shutdown-state';

import { createApiApp, type ApiApp } from '../helpers/api-app';
import { scrape } from '../helpers/metrics';
import { createWorkerApp, type WorkerApp } from '../helpers/worker-app';

let api: ApiApp;
let worker: WorkerApp;

beforeAll(async () => {
  api = await createApiApp();
  worker = await createWorkerApp();
});
afterAll(async () => {
  await worker.close();
  await api.close();
});

describe('the api', () => {
  it('is alive and ready, for a caller with no token and no version (HLT-011)', async () => {
    await api.http().get('/health/live').expect(200, { status: 'ok' });

    const { body } = (await api.http().get('/health/ready').expect(200)) as { body: object };
    expect(Object.keys((body as { details: object }).details)).toEqual(['process', 'database']);
  });

  it('keeps its probes out of the log and out of the metrics (HLT-012)', async () => {
    const before = api.logs().length;
    await api.http().get('/health/live').expect(200);
    await api.http().get('/health/ready').expect(200);

    expect(api.logs().slice(before)).toEqual([]);
    const routes = (await scrape(api)).map((sample) => sample.labels.route);
    expect(routes.filter((route) => route?.includes('health'))).toEqual([]);
  });

  it('is alive and not ready when its database does not answer (HLT-013)', async () => {
    const database = api.get(DatabaseCheck);
    const check = database.check.bind(database);
    database.check = () => Promise.reject(new Error('gone'));
    try {
      const { body } = await api.http().get('/health/ready').expect(503);
      expect(body).toMatchObject({ error: { database: { status: 'down' } } });
      await api.http().get('/health/live').expect(200);
    } finally {
      database.check = check;
    }
    await api.http().get('/health/ready').expect(200);
    expect(api.logs().filter((line) => line.level === 'error')).toEqual([]);
  });

  it('is alive and not ready once it has been told to stop (HLT-014)', async () => {
    const stopping = await createApiApp();
    try {
      stopping.get(ShutdownState).begin();

      const ready = await stopping.http().get('/health/ready').expect(503);
      expect(ready.headers.connection).toBe('close');
      await stopping.http().get('/health/live').expect(200);
    } finally {
      await stopping.close();
    }
  });
});

describe('the worker', () => {
  it('is ready with the database, Redis and its consumers, and serves nothing else (HLT-015)', async () => {
    const { body } = (await worker.http().get('/health/ready').expect(200)) as { body: object };
    expect(Object.keys((body as { details: object }).details)).toEqual([
      'process',
      'database',
      'redis',
      'broker',
    ]);
    await worker.http().get('/health/live').expect(200);
    expect(worker.routes()).toEqual(['GET /health/live', 'GET /health/ready']);
  });
});
