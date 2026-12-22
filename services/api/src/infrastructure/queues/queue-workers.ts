import { WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

import { LOGGER, type Logger } from '@shared/logger/logger';

import type { OnModuleDestroy } from '@nestjs/common';

/**
 * Stops the BullMQ workers of the process and waits for their jobs, while the database they
 * write to is still open. `@nestjs/bullmq` closes them too, but in `onApplicationShutdown`,
 * the phase in which the resources close (docs/adr/0032); by then it finds them closed.
 */
@Injectable()
export class QueueWorkers implements OnModuleDestroy {
  private readonly log: Logger;

  constructor(
    private readonly discovery: DiscoveryService,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.log = logger.child({ context: QueueWorkers.name });
  }

  async onModuleDestroy(): Promise<void> {
    const hosts = this.discovery
      .getProviders()
      .map(({ instance }) => instance as unknown)
      .filter((instance): instance is WorkerHost => instance instanceof WorkerHost);
    const closed = await Promise.allSettled(hosts.map((host) => host.worker.close()));
    for (const result of closed) {
      if (result.status === 'rejected') {
        this.log.warn({ err: result.reason as unknown }, 'queue worker not closed');
      }
    }
  }
}
