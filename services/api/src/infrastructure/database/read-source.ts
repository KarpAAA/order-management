import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';

import type { ScopedPrismaClient } from './database.tokens';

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
  constructor(private readonly cls: ClsService) {}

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
 * The read handle: looks like one tenant-scoped client and forwards every access to the
 * replica's or the primary's, decided per request by `source`. Query services keep calling
 * `db.order.findMany(...)` and never choose.
 */
export function createReadDb(
  primary: ScopedPrismaClient,
  replica: ScopedPrismaClient,
  source: ReadSource,
): ScopedPrismaClient {
  return new Proxy(primary, {
    get(_target, property) {
      const client = source.fromReplica() ? replica : primary;
      const value: unknown = Reflect.get(client, property);
      return typeof value === 'function' ? (value.bind(client) as unknown) : value;
    },
  });
}
