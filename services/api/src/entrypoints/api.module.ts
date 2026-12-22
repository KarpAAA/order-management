import { Module } from '@nestjs/common';

import { DatabaseCheck } from '@infra/health/database.check';
import { HealthModule } from '@infra/health/health.module';
import { ProcessNameModule } from '@infra/logger/logger.module';
import { SharedModule } from '@infra/shared.module';

import { CatalogHttpModule } from '@modules/catalog';
import { IdentityHttpModule } from '@modules/identity';
import { OrdersHttpModule } from '@modules/orders';

/** The HTTP process. Imports only (ops/process-model.md §2). */
@Module({
  imports: [
    ProcessNameModule.is('api'),
    SharedModule,
    HealthModule.requiring(DatabaseCheck),
    IdentityHttpModule,
    CatalogHttpModule,
    OrdersHttpModule,
  ],
})
export class ApiModule {}
