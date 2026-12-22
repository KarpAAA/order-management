import { describe, expect, it } from 'vitest';

import { createReadDb, ReadSource } from './read-source';

import type { ScopedPrismaClient, WriteDb } from './database.tokens';
import type { ClsService } from 'nestjs-cls';

/** A client that says who it is, also from a method called on it. */
const client = (name: string) =>
  ({
    name,
    whoAmI(this: { name: string }) {
      return this.name;
    },
  }) as unknown as ScopedPrismaClient;

function setUp({ inTransaction = false, replica = true } = {}) {
  const store = new Map<unknown, unknown>();
  const cls = {
    isActive: () => true,
    get: (key: unknown) => store.get(key),
    set: (key: unknown, value: unknown) => store.set(key, value),
  } as unknown as ClsService;
  const txHost = {
    isTransactionActive: () => inTransaction,
    tx: client('transaction'),
  } as unknown as WriteDb;
  const source = new ReadSource(cls, txHost);
  const db = createReadDb(client('primary'), replica ? client('replica') : undefined, source);
  const read = () => (db as unknown as { whoAmI(): string }).whoAmI();
  return { source, read };
}

describe('the read handle (ERR-004, RPL)', () => {
  it('reads the primary when nothing else was decided', () => {
    expect(setUp().read()).toBe('primary');
  });

  it('reads the replica when the request was allowed it', () => {
    const { source, read } = setUp();
    source.allowReplica({});
    expect(read()).toBe('replica');
  });

  it('reads the primary when the replica was allowed and there is none', () => {
    const { source, read } = setUp({ replica: false });
    source.allowReplica({});
    expect(read()).toBe('primary');
  });

  it('reads in the transaction of the scope: one connection for the unit of work', () => {
    const { source, read } = setUp({ inTransaction: true });
    expect(read()).toBe('transaction');
    source.allowReplica({});
    expect(read()).toBe('transaction');
  });
});
