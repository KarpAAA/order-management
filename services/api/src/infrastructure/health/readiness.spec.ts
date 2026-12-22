// Whether a process is ready, and what it says when that changes (HLT-001…006).
import { ServiceUnavailableException } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecordingLogger } from '@shared/logger/__test__/recording-logger';
import { LOGGER } from '@shared/logger/logger';

import { ShutdownState } from '../lifecycle/shutdown-state';

import { CHECK_TIMEOUT_MS, Readiness } from './readiness';
import { READINESS_CHECKS, type ReadinessCheck } from './readiness-check';

import type { TestingModule } from '@nestjs/testing';

let module: TestingModule;
let log: RecordingLogger;
let state: ShutdownState;
let readiness: Readiness;
let answer: () => Promise<unknown>;

beforeEach(async () => {
  log = new RecordingLogger();
  answer = () => Promise.resolve();
  const database: ReadinessCheck = { name: 'database', check: () => answer() };
  const other: ReadinessCheck = { name: 'broker', check: () => Promise.resolve() };
  module = await Test.createTestingModule({
    imports: [TerminusModule.forRoot({ logger: false })],
    providers: [
      Readiness,
      ShutdownState,
      { provide: READINESS_CHECKS, useValue: [database, other] },
      { provide: LOGGER, useValue: log },
    ],
  }).compile();
  readiness = module.get(Readiness);
  state = module.get(ShutdownState);
});
afterEach(async () => {
  vi.useRealTimers();
  await module.close();
});

const down = async (): Promise<unknown> => {
  try {
    await readiness.assert();
  } catch (err: unknown) {
    if (err instanceof ServiceUnavailableException) return err.getResponse();
    throw err;
  }
  throw new Error('it is ready');
};

describe('Readiness', () => {
  it('is ready when everything it needs answers (HLT-001)', async () => {
    expect(await readiness.assert()).toMatchObject({
      status: 'ok',
      details: { process: { status: 'up' }, database: { status: 'up' }, broker: { status: 'up' } },
    });
    expect(log.lines).toEqual([]);
  });

  it('is not when one does not, and tells which without telling why (HLT-002)', async () => {
    answer = () => Promise.reject(new Error('connect ECONNREFUSED db.internal:5432'));

    const body = await down();

    expect(body).toMatchObject({
      status: 'error',
      error: { database: { status: 'down' } },
      details: { broker: { status: 'up' } },
    });
    expect(JSON.stringify(body)).not.toContain('db.internal');
  });

  it('does not wait longer than the probe would (HLT-003)', async () => {
    vi.useFakeTimers();
    answer = () => new Promise(() => undefined);

    const body = down();
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);

    expect(await body).toMatchObject({ error: { database: { status: 'down' } } });
  });

  it('is not once the process has been told to stop, whatever answers (HLT-004)', async () => {
    state.begin();

    expect(await down()).toMatchObject({ error: { process: { status: 'down' } } });
    expect(log.lines).toEqual([]);
  });

  it('logs a change once, not every answer (HLT-005)', async () => {
    const refused = new Error('refused');
    await readiness.assert();
    answer = () => Promise.reject(refused);
    await down();
    await down();
    answer = () => Promise.resolve();
    await readiness.assert();
    await readiness.assert();

    expect(log.lines.map(({ level, message }) => [level, message])).toEqual([
      ['warn', 'not ready'],
      ['info', 'ready again'],
    ]);
    expect(log.lines[0]?.fields).toMatchObject({ down: ['database'], err: refused });
  });

  it('logs that it never was (HLT-005)', async () => {
    answer = () => Promise.reject(new Error('refused'));
    await down();

    expect(log.at('warn')).toHaveLength(1);
  });
});
