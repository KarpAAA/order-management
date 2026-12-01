// Which errors mean that the database was away (ERR-001, ERR-002). Every shape here was seen: a
// Postgres that was stopped, killed and started under load, reached directly and through PgBouncer.
import { describe, expect, it } from 'vitest';

import { DatabaseErrorTranslator, DatabaseUnavailableError } from './database-unavailable';

const translator = new DatabaseErrorTranslator();

/** An error of the client of Prisma, with what its driver adapter said. */
const known = (code: string, cause?: object, message = 'failed') =>
  Object.assign(new Error(message), {
    code,
    meta: cause ? { driverAdapterError: { name: 'DriverAdapterError', cause } } : {},
  });
const postgres = (code: string) => known('P2039', { kind: 'postgres', code });

describe('a database that is away (ERR-001)', () => {
  it.each([
    ['not reachable', known('P1001', { kind: 'DatabaseNotReachable' })],
    ['not reachable, by a raw query', known('P2010', { kind: 'DatabaseNotReachable' })],
    ['closed the connection', known('P1017', { kind: 'ConnectionClosed' })],
    ['closed it at the commit', new Error('failed', { cause: { kind: 'ConnectionClosed' } })],
    ['PgBouncer has no server', postgres('08P01')],
    ['a raw query of it', known('P2010', { kind: 'postgres', code: '08P01' })],
    ['told to stop', postgres('57P01')],
    ['still starting', postgres('57P03')],
    ['the primary no more', postgres('25006')],
    ['no connection left', postgres('53300')],
    ['a connection that ended', new Error('Connection terminated unexpectedly')],
    [
      'a client with no connection',
      new Error('Client has encountered a connection error and is not queryable'),
    ],
    [
      'no connection in time',
      known(
        'P2028',
        undefined,
        'Transaction API error: Unable to start a transaction in the given time.',
      ),
    ],
  ])('%s', (_name, err) => {
    const translated = translator.translate(err);

    expect(translated).toBeInstanceOf(DatabaseUnavailableError);
    expect(translated).toMatchObject({ retryable: true, cause: err });
  });
});

describe('what asking again does not repair (ERR-002)', () => {
  it.each([
    ['a unique constraint', known('P2002', { kind: 'UniqueConstraintViolation' })],
    ['a row that is not there', known('P2025')],
    ['a statement that is wrong', postgres('42601')],
    ['a permission', postgres('42501')],
    ['a transaction that took too long', known('P2028', undefined, 'Transaction already closed')],
    ['a defect', new TypeError('x is not a function')],
    ['not an error', 'ECONNREFUSED'],
  ])('%s stays as it is', (_name, err) => {
    expect(translator.translate(err)).toBe(err);
  });
});
