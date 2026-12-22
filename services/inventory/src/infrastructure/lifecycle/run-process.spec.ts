// The order a process leaves in, and that it always leaves (HLT-020…026). The host stands in
// for `process`: a signal is a call, an exit is a record.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RecordingLogger } from '@shared/logger/__test__/recording-logger';

import { runProcess, TELEMETRY_SHUTDOWN, type Booted, type ProcessHost } from './run-process';
import { ShutdownState } from './shutdown-state';

class FakeHost implements ProcessHost {
  readonly exits: number[] = [];
  private readonly handlers = new Map<string, (signal: string) => void>();
  on(signal: string, handler: (signal: string) => void): void {
    this.handlers.set(signal, handler);
  }
  exit(code: number): void {
    this.exits.push(code);
  }
  send(signal: string): void {
    this.handlers.get(signal)?.(signal);
  }
}

const globals = globalThis as Record<symbol, unknown>;
let host: FakeHost;
let log: RecordingLogger;
let steps: string[];
let state: ShutdownState;

const booted = (overrides: Partial<Booted> = {}): Booted => ({
  app: {
    close: (signal) => {
      steps.push(`close ${String(signal)} draining=${String(state.draining)}`);
      return Promise.resolve();
    },
  },
  state,
  log,
  drainTimeoutMs: 30_000,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  log = new RecordingLogger();
  steps = [];
  state = new ShutdownState();
  globals[TELEMETRY_SHUTDOWN] = () => {
    steps.push('telemetry');
    return Promise.resolve();
  };
});
afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(globals, TELEMETRY_SHUTDOWN);
});

/** A promise a test settles when it wants to. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('runProcess', () => {
  it.each(['SIGTERM', 'SIGINT'])(
    'on %s: stops being ready, closes the application, sends the telemetry, exits 0 (HLT-020)',
    async (signal) => {
      await runProcess(() => Promise.resolve(booted()), host);

      host.send(signal);
      await settle();

      expect(steps).toEqual([`close ${signal} draining=true`, 'telemetry']);
      expect(host.exits).toEqual([0]);
    },
  );

  it('waits for the application as long as the drain may take (HLT-021)', async () => {
    const drained = deferred<undefined>();
    await runProcess(
      () => Promise.resolve(booted({ app: { close: () => drained.promise } })),
      host,
    );

    host.send('SIGTERM');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(host.exits).toEqual([]);

    drained.resolve(undefined);
    await settle();
    expect(host.exits).toEqual([0]);
  });

  it('gives up after that, says so and exits 1, its telemetry sent (HLT-022)', async () => {
    await runProcess(
      () => Promise.resolve(booted({ app: { close: () => new Promise<void>(() => undefined) } })),
      host,
    );

    host.send('SIGTERM');
    await vi.advanceTimersByTimeAsync(30_000);

    expect(steps).toEqual(['telemetry']);
    expect(host.exits).toEqual([1]);
    expect(log.lines.filter((line) => line.level === 'error')).toHaveLength(1);
  });

  it('exits 1 and logs the error when the application does not close (HLT-023)', async () => {
    const failure = new Error('no');
    await runProcess(
      () => Promise.resolve(booted({ app: { close: () => Promise.reject(failure) } })),
      host,
    );

    host.send('SIGTERM');
    await settle();

    expect(host.exits).toEqual([1]);
    expect(log.lines.find((line) => line.level === 'error')?.fields).toMatchObject({
      err: failure,
    });
  });

  it('does not wait for a Collector that is away (HLT-024)', async () => {
    globals[TELEMETRY_SHUTDOWN] = () => new Promise<void>(() => undefined);
    await runProcess(() => Promise.resolve(booted()), host);

    host.send('SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);

    expect(host.exits).toEqual([0]);
  });

  it('leaves the same way when the telemetry fails, or when there is none (HLT-024)', async () => {
    globals[TELEMETRY_SHUTDOWN] = () => Promise.reject(new Error('refused'));
    await runProcess(() => Promise.resolve(booted()), host);
    host.send('SIGTERM');
    await settle();
    expect(host.exits).toEqual([0]);

    Reflect.deleteProperty(globals, TELEMETRY_SHUTDOWN);
    const second = new FakeHost();
    await runProcess(() => Promise.resolve(booted()), second);
    second.send('SIGTERM');
    await settle();
    expect(second.exits).toEqual([0]);
  });

  it('exits at once when it is told to stop while it boots (HLT-025)', async () => {
    const boot = deferred<Booted>();
    const running = runProcess(() => boot.promise, host);

    host.send('SIGTERM');
    expect(host.exits).toEqual([0]);

    boot.resolve(booted());
    await running;
  });

  it('closes once, however often it is told (HLT-026)', async () => {
    await runProcess(() => Promise.resolve(booted()), host);

    host.send('SIGTERM');
    host.send('SIGTERM');
    host.send('SIGINT');
    await settle();

    expect(steps).toEqual(['close SIGTERM draining=true', 'telemetry']);
    expect(host.exits).toEqual([0]);
  });
});
