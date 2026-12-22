import { Inject, Injectable, Optional } from '@nestjs/common';

import { databaseConfig, type DatabaseConfig } from '@config/configuration';
import { LOGGER, type Logger } from '@shared/logger/logger';
import { METRICS, type Metrics } from '@shared/observability/metrics';
import { silentMetrics } from '@shared/observability/silent-metrics';

import { PrismaClient } from './generated/prisma/client';
import { MeasuredPrismaPg, measurePool } from './pool.metrics';

import type { Prisma } from './generated/prisma/client';
import type { OnApplicationShutdown, OnModuleInit } from '@nestjs/common';

/**
 * The single PrismaClient of the process, WITHOUT tenant scoping. Modules never inject it
 * for tenant data: they get the scoped handles from `database.tokens.ts`. The only consumers
 * are the scoped client factory, identity's documented cross-tenant reads (`asUser`) and the
 * partition adapter of orders. Row-Level Security still applies to it: a tenant table read
 * through this client with no context returns nothing.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(databaseConfig.KEY) config: DatabaseConfig,
    @Inject(LOGGER) logger: Logger,
    // left out by a test that builds the client by hand
    @Optional() @Inject(METRICS) metrics: Metrics = silentMetrics,
  ) {
    super({
      // No `statementNameGenerator`: the adapter then sends unnamed statements only, which is
      // what PgBouncer in transaction mode needs (docs/adr/0008-pgbouncer-transaction-mode.md).
      adapter: new MeasuredPrismaPg(
        { connectionString: config.url, max: config.poolMax },
        measurePool(metrics, 'primary'),
      ),
      log: config.logQueries
        ? ['warn', 'error', { emit: 'event', level: 'query' }]
        : ['warn', 'error'],
    });
    // Subscribed here, not in onModuleInit: the tenant-scoped client ($extends) inherits this
    // class's methods, so Nest runs onModuleInit on it too — and extended clients have no $on.
    if (config.logQueries) {
      // the statement with its placeholders: the parameters are never logged
      const log = logger.child({ context: 'Prisma' });
      this.onQuery((e) => {
        log.debug({ durationMs: e.duration, query: e.query }, 'query');
      });
    }
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /** Last: what is being ended still writes (docs/adr/0032). */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Runs one query as `userId`: `app.user_id` is set for the transaction of that query, and the
   * `own_memberships` policy lets the user's memberships through, in any workspace. For the
   * reads that are cross-tenant by nature; the query is built on this client and not awaited.
   */
  async asUser<T>(userId: string, query: Prisma.PrismaPromise<T>): Promise<T> {
    const [, result] = await this.$transaction([
      this.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`,
      query,
    ]);
    return result;
  }

  /**
   * Subscribes to every SQL statement. Only fires with DATABASE_LOG_QUERIES=true; used for the
   * debug log and by the e2e N+1 guard (`countQueries` in test/helpers/api-app.ts).
   */
  onQuery(listener: (event: Prisma.QueryEvent) => void): void {
    // the class is declared without log generics, so `query` is not in its $on signature
    (this as unknown as PrismaClient<'query'>).$on('query', listener);
  }
}
