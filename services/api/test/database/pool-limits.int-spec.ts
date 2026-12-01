// A pool beside a machine that lost its power (ERR-003): its connections go silent, with no
// error and no end.
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { limitSilence } from '@infra/database/pool.limits';

import { cuttable, type CuttableUrl } from '../helpers/cut';

const SILENCE_MS = 400;

let way: CuttableUrl;
let pool: Pool;

beforeAll(async () => {
  way = await cuttable(process.env.DATABASE_URL ?? '');
  pool = new Pool({ connectionString: way.url, max: 1 });
  pool.on('error', () => undefined);
  limitSilence(pool, SILENCE_MS);
});
afterAll(async () => {
  await pool.end();
  await way.close();
});

describe('ERR-003 a connection that went silent', () => {
  it('is ended, and its place in the pool is free again', async () => {
    await pool.query('SELECT 1');
    way.silence();

    await expect(pool.query('SELECT 1')).rejects.toThrow('Connection terminated');

    expect((await pool.query('SELECT 1')).rowCount).toBe(1);
  });

  it('is ended inside a transaction too', async () => {
    const client = await pool.connect();
    client.on('error', () => undefined);
    await client.query('BEGIN');
    way.silence();

    await expect(client.query('SELECT 1')).rejects.toThrow('Connection terminated');
    client.release();

    expect((await pool.query('SELECT 1')).rowCount).toBe(1);
  });

  it('is left alone while a transaction only pauses', async () => {
    const client = await pool.connect();
    await client.query('BEGIN');
    await new Promise((resolve) => setTimeout(resolve, SILENCE_MS * 3));

    await client.query('SELECT 1');
    await client.query('COMMIT');
    client.release();
  });
});
