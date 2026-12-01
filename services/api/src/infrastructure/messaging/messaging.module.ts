import { AmqpConnection } from '@golevelup/nestjs-rabbitmq';
import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { rabbitConfig } from '@config/configuration';
import { LOGGER } from '@shared/logger/logger';

import { connectRabbit } from './rabbit-connection';
import { RabbitSubscribers } from './rabbit-subscribers';

/**
 * The broker connection of the worker. The api process has none: what it sends is a row of
 * the outbox, so it boots and works with the broker away (docs/adr/0032). A module publishes through `AmqpConnection` from an
 * adapter of its own port, and consumes with `@RabbitSubscribe` in a `*.consumer.ts` of its
 * worker module.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
  providers: [
    { provide: AmqpConnection, inject: [rabbitConfig.KEY, LOGGER], useFactory: connectRabbit },
    RabbitSubscribers,
  ],
  exports: [AmqpConnection, RabbitSubscribers],
})
export class MessagingModule {}
