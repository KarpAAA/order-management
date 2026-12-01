import { Injectable } from '@nestjs/common';

import { RabbitSubscribers } from '../messaging/rabbit-subscribers';

import { ReadinessCheck } from './readiness-check';

/** Connected, and every queue of the process has its consumer: an event before that is missed. */
@Injectable()
export class BrokerCheck extends ReadinessCheck {
  readonly name = 'broker';

  constructor(private readonly subscribers: RabbitSubscribers) {
    super();
  }

  check(): Promise<unknown> {
    return this.subscribers.ready
      ? Promise.resolve()
      : Promise.reject(new Error('not connected, or not subscribed yet'));
  }
}
