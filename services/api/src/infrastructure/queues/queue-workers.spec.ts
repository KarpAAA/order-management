// The end of the BullMQ workers (HLT-044): asked of every one, waited for, in the phase in
// which the database is still open.
import { WorkerHost } from '@nestjs/bullmq';
import { describe, expect, it } from 'vitest';

import { RecordingLogger } from '@shared/logger/__test__/recording-logger';

import { QueueWorkers } from './queue-workers';

import type { DiscoveryService } from '@nestjs/core';

class Host extends WorkerHost {
  constructor(private readonly close: () => Promise<void>) {
    super();
  }
  override get worker(): never {
    return { close: this.close } as never;
  }
  process(): Promise<void> {
    return Promise.resolve();
  }
}

const discovering = (...instances: unknown[]) =>
  ({ getProviders: () => instances.map((instance) => ({ instance })) }) as DiscoveryService;

describe('QueueWorkers', () => {
  it('waits for the job of every worker, and leaves other providers alone', async () => {
    let end: () => void = () => undefined;
    const job = new Promise<void>((resolve) => {
      end = resolve;
    });
    const closed: string[] = [];
    const idle = new Host(() => {
      closed.push('idle');
      return Promise.resolve();
    });
    const busy = new Host(async () => {
      await job;
      closed.push('busy');
    });
    const workers = new QueueWorkers(discovering(idle, {}, null, busy), new RecordingLogger());

    let stopped = false;
    const stopping = workers.onModuleDestroy().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['idle']);
    expect(stopped).toBe(false);

    end();
    await stopping;
    expect(closed).toEqual(['idle', 'busy']);
  });

  it('closes the others when one cannot be closed', async () => {
    const log = new RecordingLogger();
    const closed: string[] = [];
    const broken = new Host(() => Promise.reject(new Error('gone')));
    const fine = new Host(() => {
      closed.push('fine');
      return Promise.resolve();
    });

    await new QueueWorkers(discovering(broken, fine), log).onModuleDestroy();

    expect(closed).toEqual(['fine']);
    expect(log.at('warn')).toHaveLength(1);
  });
});
