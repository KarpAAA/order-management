import { Inject, Injectable } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { ClsService } from 'nestjs-cls';

import type { ScopedPrismaClient, WriteDb } from './database.tokens';

const REPLICA = Symbol('read.replica');

/** A read of the replica; `after` is the WAL position the replica must have replayed, if any. */
export interface ReplicaRead {
  after?: string;
}

/**
 * Where the reads of the current request go, held in CLS. The primary unless the request was
 * allowed the replica, which happens in one place: `ReadRoutingInterceptor`, for a GET. A
 * mutating request, a job and anything that never asked therefore read the primary.
 */
@Injectable()
export class ReadSource {
  constructor(
    private readonly cls: ClsService,
    @Inject(TransactionHost) private readonly txHost: WriteDb,
  ) {}

  /**
   * The transaction of the current scope, when one is open: a read in it holds no second
   * connection and sees what the transaction wrote (docs/adr/0035).
   */
  transaction(): object | undefined {
    return this.txHost.isTransactionActive() ? this.txHost.tx : undefined;
  }

  fromReplica(): boolean {
    return this.current() !== undefined;
  }

  /** The position a read of the replica waits for: the last write of the caller. */
  replicaAfter(): string | undefined {
    return this.current()?.after;
  }

  allowReplica(read: ReplicaRead): void {
    this.cls.set(REPLICA, read);
  }

  /**
   * Takes the replica away again for the rest of the request: what is read from here on is
   * stored (a cache fill), and a stored row must not come from the past.
   */
  requirePrimary(): void {
    if (this.cls.isActive()) this.cls.set(REPLICA, undefined);
  }

  private current(): ReplicaRead | undefined {
    return this.cls.isActive() ? this.cls.get<ReplicaRead | undefined>(REPLICA) : undefined;
  }
}

/**
 * The read handle: looks like one tenant-scoped client and forwards every access to where the
 * read belongs. Query services keep calling `db.order.findMany(...)` and never choose:
 *
 * - inside a transaction of the current scope, that transaction (docs/adr/0035). A read that
 *   took a second connection while its transaction holds one would wait for itself as soon as
 *   the pool is busy, and would not see what that transaction wrote;
 * - the replica, when the request was allowed it (`source`);
 * - the primary.
 */
export function createReadDb(
  primary: ScopedPrismaClient,
  replica: ScopedPrismaClient | undefined,
  source: ReadSource,
): ScopedPrismaClient {
  const choose = (): object =>
    source.transaction() ?? (replica && source.fromReplica() ? replica : primary);
  return new Proxy(primary, {
    get(_target, property) {
      const client = choose();
      const value: unknown = Reflect.get(client, property);
      return typeof value === 'function' ? (value.bind(client) as unknown) : value;
    },
  });
}
