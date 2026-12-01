import { Injectable } from '@nestjs/common';

import type { ErrorTranslator } from '@shared/errors/error-translator';
import { InfrastructureError } from '@shared/errors/infrastructure-error';

/**
 * The database did not answer, or left in the middle. Whether a commit that was under way went
 * through is not known: the caller asks again, with the same Idempotency-Key where there is one.
 */
export class DatabaseUnavailableError extends InfrastructureError {
  readonly code = 'DATABASE_UNAVAILABLE';
  readonly retryable = true;

  constructor(cause: unknown) {
    super('the database is not available', { cause });
  }
}

/** What the driver adapter of Prisma calls it. */
const DRIVER_KINDS: ReadonlySet<unknown> = new Set([
  'DatabaseNotReachable',
  'ConnectionClosed',
  'SocketTimeout',
  'TooManyConnections',
]);

/**
 * SQLSTATE: 08… the connection (PgBouncer answers 08P01 for a server it cannot reach), 57P01…03
 * a server that stops or starts, 53300 no connection left, 25006 a write that met a server which
 * is the primary no more.
 */
const SQLSTATE = /^(08...|57P0[123]|53300|25006)$/;

/** `pg` has no code for these: it throws a plain `Error`, and the adapter lets it through. */
const DRIVER_MESSAGES = [
  'Connection terminated',
  'Client has encountered a connection error',
  'timeout exceeded when trying to connect',
];

/** No connection was free in time: Prisma has one code for this and for a transaction too long. */
const NO_TRANSACTION = 'Unable to start a transaction in the given time';

interface DriverCause {
  kind?: unknown;
  code?: unknown;
}

/** The cause the driver adapter gave: on its own error, or inside the one of the client. */
function driverCauseOf(err: Error): DriverCause | undefined {
  const { meta } = err as { meta?: { driverAdapterError?: { cause?: DriverCause } } };
  return meta?.driverAdapterError?.cause ?? (err.cause as DriverCause | undefined);
}

export function isDatabaseUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  if (code === 'P1001' || code === 'P1017') return true;
  if (code === 'P2028') return err.message.includes(NO_TRANSACTION);
  const cause = driverCauseOf(err);
  if (DRIVER_KINDS.has(cause?.kind)) return true;
  if (cause?.kind === 'postgres') return SQLSTATE.test(String(cause.code));
  return DRIVER_MESSAGES.some((message) => err.message.startsWith(message));
}

@Injectable()
export class DatabaseErrorTranslator implements ErrorTranslator {
  translate(err: unknown): unknown {
    return isDatabaseUnavailable(err) ? new DatabaseUnavailableError(err) : err;
  }
}
