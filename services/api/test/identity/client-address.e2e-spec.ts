// Whose address a refused login is logged with (NET-001, NET-002): the one the proxy in front
// of the api has written, and never one the caller has written into the header.
import { afterEach, describe, expect, it } from 'vitest';

import { createApiApp, type ApiApp } from '../helpers/api-app';
import { V1 } from '../helpers/paths';

const FORGED = '8.8.8.8';
const WRITTEN_BY_PROXY = '203.0.113.7';

let api: ApiApp | undefined;
afterEach(async () => {
  await api?.close();
  api = undefined;
});

/** The address in the line of a login that was refused. */
async function loggedAddress(trustProxyHops: number): Promise<unknown> {
  api = await createApiApp({ trustProxyHops });
  await api
    .http()
    .post(`${V1}/auth/login`)
    .set('X-Forwarded-For', `${FORGED}, ${WRITTEN_BY_PROXY}`)
    .send({ email: 'nobody@example.test', password: 'long-enough-1' })
    .expect(401);
  return api.logs().find((line) => line.code === 'INVALID_CREDENTIALS')?.ip;
}

describe('the address of the caller', () => {
  it('is the one the proxy wrote, when there is one proxy (NET-001)', async () => {
    expect(await loggedAddress(1)).toBe(WRITTEN_BY_PROXY);
  });

  it('is the one of the connection, when there is none: the header is not believed (NET-002)', async () => {
    expect(await loggedAddress(0)).toMatch(/127\.0\.0\.1$|^::1$/);
  });
});
