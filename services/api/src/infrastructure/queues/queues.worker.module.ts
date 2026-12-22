// transport · worker
import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { QueueWorkers } from './queue-workers';

/** The end of every `@Processor` of the process. In the worker, which is where they run. */
@Module({
  imports: [DiscoveryModule],
  providers: [QueueWorkers],
})
export class QueuesWorkerModule {}
