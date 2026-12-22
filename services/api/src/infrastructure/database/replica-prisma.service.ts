import { Inject, Injectable, Optional } from '@nestjs/common';

import { databaseConfig, type DatabaseConfig } from '@config/configuration';
import { LOGGER, type Logger } from '@shared/logger/logger';
import { METRICS, type Metrics } from '@shared/observability/metrics';
import { silentMetrics } from '@shared/observability/silent-metrics';

import { PrismaClient } from './generated/prisma/client';
import { MeasuredPrismaPg, measurePool } from './pool.metrics';
import { PrismaService } from './prisma.service';

import type { OnApplicationShutdown } from '@nestjs/common';

/**
 * The client of the read replica, WITHOUT tenant scoping (docs/adr/0009-read-replica-routing.md).
 * With no `DATABASE_REPLICA_URL` there is no replica: `client` is the primary and nothing is
 * routed. Nothing connects at boot: a replica that is down must not stop the process.
 */
@Injectable()
export class ReplicaPrismaService implements OnApplicationShutdown {
  readonly enabled: boolean;
  readonly client: PrismaClient;
  private readonly log: Logger;

  constructor(
    @Inject(databaseConfig.KEY) config: DatabaseConfig,
    primary: PrismaService,
    @Inject(LOGGER) logger: Logger,
    @Optional() @Inject(METRICS) metrics: Metrics = silentMetrics,
  ) {
    this.log = logger.child({ context: 'ReadReplica' });
    this.enabled = config.replicaUrl !== undefined;
    this.client = config.replicaUrl
      ? createReplicaClient(config.replicaUrl, config, logger, metrics)
      : primary;
  }

  /** A read that could have been served here and was not: the primary serves it. */
  reportUnanswered(err: unknown): void {
    this.log.warn({ err }, 'the replica did not answer, reading the primary');
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.enabled) await this.client.$disconnect();
  }
}

function createReplicaClient(
  url: string,
  config: DatabaseConfig,
  logger: Logger,
  metrics: Metrics,
): PrismaClient {
  // the same adapter options as the primary: the replica is reached through PgBouncer too
  const client = new PrismaClient({
    adapter: new MeasuredPrismaPg(
      { connectionString: url, max: config.poolMax },
      measurePool(metrics, 'replica'),
    ),
    log: config.logQueries
      ? ['warn', 'error', { emit: 'event', level: 'query' }]
      : ['warn', 'error'],
  });
  if (config.logQueries) {
    const log = logger.child({ context: 'PrismaReplica' });
    (client as unknown as PrismaClient<'query'>).$on('query', (e) => {
      log.debug({ durationMs: e.duration, query: e.query }, 'query');
    });
  }
  return client;
}
