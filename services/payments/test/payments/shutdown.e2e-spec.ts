// The service is told to stop while it works (HLT-040…042): what has begun ends as if nothing
// had happened, what has not waits in the queue for the next process.
import { ChargePaymentV1 } from '@oms/contracts';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { TestPsp } from '../doubles/test-psp';
import { connectTestBroker, type TestBroker } from '../helpers/broker';
import { waitFor } from '../helpers/waiting';
import { createWorkerApp, type WorkerApp } from '../helpers/worker-app';
import { testDb } from '../setup/db';

// With one message at a time a command that comes later waits behind the charge under way
// whether there is a consumer or not.
process.env.RABBITMQ_PREFETCH = '5';

const COMMANDS_QUEUE = 'payments.commands';
const WORKSPACE = '01927f4e-8b2a-7c3d-9e4f-5a6b7c8d9e02';

let psp: TestPsp;
let broker: TestBroker;
let service: WorkerApp;

beforeAll(async () => {
  broker = await connectTestBroker();
});
afterAll(() => broker.close());
beforeEach(async () => {
  psp = new TestPsp();
  service = await createWorkerApp(psp);
});
afterEach(async () => {
  await service.close();
  // a command that was left waiting is not the business of the next test
  await broker.take(COMMANDS_QUEUE);
});

const charge = (orderId: string) =>
  ChargePaymentV1.create(
    {
      messageId: uuidv7(),
      occurredAt: new Date(),
      workspaceId: WORKSPACE,
      correlationId: uuidv7(),
    },
    {
      orderId,
      paymentAttempt: 1,
      amount: { amountMinor: 1250, currency: 'EUR' },
      idempotencyKey: `${orderId}:1`,
    },
  );

/** The service is inside the charge of the order it is returned for. */
async function chargeUnderWay(): Promise<{ orderId: string; release: () => void }> {
  const orderId = uuidv7();
  const release = psp.hold(orderId);
  await broker.send(charge(orderId));
  await waitFor(
    () => psp.calls(orderId).length,
    (calls) => calls === 1,
    { what: 'the charge to reach the provider' },
  );
  return { orderId, release };
}

/** Until the service has cancelled its consumer, with the charge still under way. */
const stoppedConsuming = () =>
  waitFor(() => service.logs().some((line) => line.msg === 'no longer consuming'), Boolean, {
    what: 'the consumer to be cancelled',
  });

/** Connections the service has to its database: a client that is used after its close opens one again. */
async function connections(): Promise<number> {
  const [row] = await testDb().$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM pg_stat_activity
     WHERE datname = current_database() AND usename = 'payments_app'`;
  return row?.count ?? 0;
}

describe('a service that is told to stop', () => {
  it('ends the charge it is making, with its rows, and acknowledges the command (HLT-040)', async () => {
    const { orderId, release } = await chargeUnderWay();

    const closed = service.close();
    await stoppedConsuming();
    release();
    await closed;

    expect(await testDb().payment.findFirstOrThrow({ where: { orderId } })).toMatchObject({
      status: 'SUCCEEDED',
    });
    const answers = await testDb().outboxMessage.findMany({
      where: { routingKey: 'payments.payment-succeeded' },
    });
    expect(answers.some((row) => JSON.stringify(row.payload).includes(orderId))).toBe(true);
    expect(await broker.depth(COMMANDS_QUEUE)).toBe(0);
    // nothing was written past the end of the database client
    expect(await connections()).toBe(0);
  });

  it('takes no command that comes after it was told (HLT-041)', async () => {
    const { release } = await chargeUnderWay();
    const closed = service.close();
    await stoppedConsuming();

    const late = uuidv7();
    await broker.send(charge(late));
    release();
    await closed;

    expect(psp.calls(late)).toEqual([]);
    expect(await broker.depth(COMMANDS_QUEUE)).toBe(1);
  });

  it('does not close before the work has ended (HLT-042)', async () => {
    const { release } = await chargeUnderWay();
    let done = false;
    const closed = service.close().then(() => {
      done = true;
    });
    await stoppedConsuming();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(done).toBe(false);
    release();
    await closed;
  });
});
