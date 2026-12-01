import type { Logger } from '@shared/logger/logger';

import type { ShutdownState } from './shutdown-state';

/**
 * Where `src/instrumentation.ts` leaves the function that sends what is still in its buffers.
 * A global symbol, not an import: the preload imports nothing of ours and nothing imports it
 * (docs/adr/0025).
 */
export const TELEMETRY_SHUTDOWN = Symbol.for('oms.telemetry.shutdown');

/** The telemetry is worth this much waiting, and no more. */
const TELEMETRY_TIMEOUT_MS = 3000;

/** What this needs of `process`. */
export interface ProcessHost {
  on(signal: string, handler: (signal: string) => void): unknown;
  exit(code: number): void;
}

export interface Booted {
  app: { close(signal?: string): Promise<void> };
  state: ShutdownState;
  log: Logger;
  /** How long work that has begun may take to end. Below the grace period of the platform. */
  drainTimeoutMs: number;
}

type Outcome = { kind: 'done' } | { kind: 'timeout' } | { kind: 'failed'; err: unknown };

const timeout = (ms: number): Promise<Outcome> =>
  new Promise((resolve) =>
    setTimeout(() => {
      resolve({ kind: 'timeout' });
    }, ms),
  );

const outcomeOf = (work: Promise<unknown>): Promise<Outcome> =>
  work.then(
    () => ({ kind: 'done' }),
    (err: unknown) => ({ kind: 'failed', err }),
  );

function closeTelemetry(): Promise<unknown> {
  const close = (globalThis as Record<symbol, unknown>)[TELEMETRY_SHUTDOWN];
  return typeof close === 'function' ? (close as () => Promise<unknown>)() : Promise.resolve();
}

/**
 * Boots the process, and ends it when it is told to (docs/adr/0032):
 *
 *   not ready → `app.close()` (the shutdown hooks of Nest) → the telemetry → exit.
 *
 * In place of `app.enableShutdownHooks()`, which runs the same hooks: after them Nest sends the
 * signal to itself, and PID 1, which is what we are in a container, ignores a signal it has no
 * handler for. Its other way out, `useProcessExit`, waits for no telemetry. Neither has a limit.
 *
 * The handlers are there before the boot begins: for PID 1 a SIGTERM with no handler is no
 * signal at all, and the pod would wait for its SIGKILL.
 */
export async function runProcess(
  boot: () => Promise<Booted>,
  host: ProcessHost = process,
): Promise<void> {
  const running: { booted?: Booted } = {};
  let stopping = false;

  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    const { booted } = running;
    // nothing has been taken on yet
    if (!booted) {
      host.exit(0);
      return;
    }
    const { app, state, drainTimeoutMs } = booted;
    const log = booted.log.child({ context: 'Process' });
    const startedAt = performance.now();
    log.info({ signal }, 'stopping');
    state.begin();

    const closed = await Promise.race([outcomeOf(app.close(signal)), timeout(drainTimeoutMs)]);
    const durationMs = Math.round(performance.now() - startedAt);
    if (closed.kind === 'done') log.info({ durationMs }, 'stopped');
    else if (closed.kind === 'failed') log.error({ err: closed.err, durationMs }, 'stop failed');
    else log.error({ drainTimeoutMs }, 'work was cut off: it did not end in time');

    await Promise.race([outcomeOf(closeTelemetry()), timeout(TELEMETRY_TIMEOUT_MS)]);
    host.exit(closed.kind === 'done' ? 0 : 1);
  };

  for (const signal of ['SIGTERM', 'SIGINT']) {
    host.on(signal, (received) => void stop(received));
  }
  running.booted = await boot();
}
