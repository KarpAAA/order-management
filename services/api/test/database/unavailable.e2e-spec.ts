// What a client is told while the database is away (ERR-001): a failover takes seconds, and a
// client that is told to come back, comes back with the same Idempotency-Key.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApiApp, type ApiApp } from '../helpers/api-app';
import { cuttable, type CuttableUrl } from '../helpers/cut';
import { ordersPath } from '../helpers/paths';
import { createTenant } from '../helpers/tenant';

let api: ApiApp;
let database: CuttableUrl;

beforeAll(async () => {
  database = await cuttable(process.env.DATABASE_URL ?? '');
  api = await createApiApp({ databaseUrl: database.url });
});
afterAll(async () => {
  await api.close();
  await database.close();
});

describe('ERR-001 the database is away', () => {
  it('answers 503 with Retry-After, in a guard and in a use case, and works again after', async () => {
    const t = await createTenant();
    const body = { items: [{ productId: t.productId, quantity: 1 }] };
    const key = '7d1c6c1e-5f5f-4b51-9d3c-3f1f0a1b2c3d';
    const create = () =>
      api.http().post(ordersPath(t.workspaceId)).set(t.as).set('Idempotency-Key', key).send(body);
    database.cut();

    const list = () => api.http().get(ordersPath(t.workspaceId)).set(t.as);
    for (const request of [list, create]) {
      const res = await request().expect(503);
      expect(res.body).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
      expect(res.headers['retry-after']).toBe('5');
    }

    database.mend();
    const created = await create().expect(201);
    const repeated = await create().expect(201);
    expect(repeated.body).toEqual(created.body);
  });

  it('logs what it was, once per request', async () => {
    const t = await createTenant();
    const before = api.logs().length;
    database.cut();
    await api.http().get(ordersPath(t.workspaceId)).set(t.as).expect(503);
    database.mend();

    const errors = api
      .logs()
      .slice(before)
      .filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'DATABASE_UNAVAILABLE', status: 503 });
  });
});
