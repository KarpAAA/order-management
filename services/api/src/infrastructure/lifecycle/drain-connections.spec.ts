// A connection a client keeps is let go of by the answer it gets, never by an error (HLT-030).
// A real server and a real client: what matters is what the two do with the header.
import { createServer, get, Agent, type IncomingMessage, type Server } from 'node:http';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { drainConnections } from './drain-connections';
import { ShutdownState } from './shutdown-state';

import type { AddressInfo } from 'node:net';

let state: ShutdownState;
let server: Server;
let agent: Agent;
let answer: (() => void) | undefined;

beforeEach(async () => {
  state = new ShutdownState();
  const drain = drainConnections(state);
  answer = undefined;
  server = createServer((req, res) => {
    drain(req, res, () => {
      if (req.url === '/held') answer = () => res.end('ok');
      else res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  agent = new Agent({ keepAlive: true, maxSockets: 1 });
});
afterEach(() => {
  agent.destroy();
  server.closeAllConnections();
  server.close();
});

const request = (path: string): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    get({ host: '127.0.0.1', port, path, agent }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve(res);
      });
    }).on('error', reject);
  });

const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe('drainConnections', () => {
  it('leaves a connection open while the process works', async () => {
    expect((await request('/quick')).headers.connection).toBe('keep-alive');
  });

  it('tells a request that came before the stop to close its connection (HLT-030)', async () => {
    const held = request('/held');
    await until(() => answer !== undefined);

    state.begin();
    answer?.();

    const res = await held;
    expect(res.statusCode).toBe(200);
    expect(res.headers.connection).toBe('close');
  });

  it('answers one that came after it, and closes its connection too (HLT-030)', async () => {
    await request('/quick');
    state.begin();

    const res = await request('/quick');
    expect(res.statusCode).toBe(200);
    expect(res.headers.connection).toBe('close');
  });

  it('lets the server close under a client that never stops asking (HLT-031)', async () => {
    const asking = { on: true };
    const client = (async () => {
      while (asking.on) {
        try {
          await request('/quick');
        } catch {
          return; // refused: the server is closed
        }
      }
    })();
    await request('/quick');

    state.begin();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );

    asking.on = false;
    await client;
  });
});
