// A request, a message and a job hold one connection of the pool at a time (ERR-004). One that
// asks for a second while it holds the first waits for itself as soon as the pool is busy: a
// burst of writes fills the pool with transactions whose reads wait for a place, and a
// healthy database answers 503 (docs/adr/0034). With a pool of one that is every request, so
// a pool of one is the proof.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApiApp, type ApiApp } from '../helpers/api-app';
import { connectTestBroker, paymentSucceeded, type TestBroker } from '../helpers/broker';
import { orderPath, ordersPath } from '../helpers/paths';
import { createTenant } from '../helpers/tenant';
import { waitForStatus } from '../helpers/waiting';
import { createWorkerApp, type WorkerApp } from '../helpers/worker-app';

const ONE = 1;
const AT_ONCE = 5;

let api: ApiApp;
let worker: WorkerApp;
let broker: TestBroker;

beforeAll(async () => {
  // first: its queue must be bound before the api publishes anything
  broker = await connectTestBroker();
  api = await createApiApp({ poolMax: ONE });
  worker = await createWorkerApp({ poolMax: ONE });
});
afterAll(async () => {
  try {
    await worker.close();
  } finally {
    await api.close();
    await broker.close();
  }
});

describe('ERR-004 one connection of the pool at a time', () => {
  it('creates, places and pays orders with a pool of one, several at once', async () => {
    const t = await createTenant();
    const body = { items: [{ productId: t.productId, quantity: 1 }] };

    const created = await Promise.all(
      Array.from({ length: AT_ONCE }, () =>
        api.http().post(ordersPath(t.workspaceId)).set(t.as).send(body),
      ),
    );
    expect(created.map((res) => res.status)).toEqual(Array(AT_ONCE).fill(201));

    const ids = created.map((res) => (res.body as { id: string }).id);
    const placed = await Promise.all(
      ids.map((id) =>
        api
          .http()
          .post(`${orderPath(t.workspaceId, id)}/place`)
          .set(t.as)
          .send({ version: 0 }),
      ),
    );
    expect(placed.map((res) => res.status)).toEqual(Array(AT_ONCE).fill(202));

    for (const id of ids) {
      await broker.waitForCommands(id);
      await broker.publish(
        paymentSucceeded({ workspaceId: t.workspaceId, orderId: id, paymentAttempt: 1 }, 'ch_1'),
      );
    }
    for (const id of ids) {
      const order = await waitForStatus(api, orderPath(t.workspaceId, id), t.as, ['PAID']);
      expect(order).toMatchObject({ status: 'PAID' });
    }
  });
});
