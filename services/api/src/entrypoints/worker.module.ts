import { Module } from '@nestjs/common';

import { IdempotencyWorkerModule } from '@infra/idempotency/idempotency.worker.module';
import { InboxWorkerModule } from '@infra/inbox/inbox.worker.module';
import { ProcessNameModule } from '@infra/logger/logger.module';
import { MessagingModule } from '@infra/messaging/messaging.module';
import { ObservabilityWorkerModule } from '@infra/observability/observability.worker.module';
import { OutboxWorkerModule } from '@infra/outbox/outbox.worker.module';
import { SharedModule } from '@infra/shared.module';

import { OrdersWorkerModule } from '@modules/orders';

/**
 * The worker process, and the only one with a connection to the broker: queue and broker consumers, cron, the relay of the outbox, the cleanup
 * of the inbox. Imports only (ops/process-model.md §2).
 */
@Module({
  imports: [
    ProcessNameModule.is('worker'),
    SharedModule,
    MessagingModule,
    OrdersWorkerModule,
    OutboxWorkerModule,
    InboxWorkerModule,
    IdempotencyWorkerModule,
    ObservabilityWorkerModule,
  ],
})
export class WorkerModule {}
