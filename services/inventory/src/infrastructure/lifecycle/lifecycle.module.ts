import { Global, Module } from '@nestjs/common';

import { ShutdownState } from './shutdown-state';

/** What every process knows about its own end (docs/adr/0032). */
@Global()
@Module({
  providers: [ShutdownState],
  exports: [ShutdownState],
})
export class LifecycleModule {}
