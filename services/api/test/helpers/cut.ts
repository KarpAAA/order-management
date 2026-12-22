// A way to a server that can be cut and mended: the failure of a network or of a server, for one
// application, while the container goes on serving the other test files.
import { connect, createServer } from 'node:net';

import type { AddressInfo, Socket } from 'node:net';

export interface CuttableUrl {
  url: string;
  /** Ends the connections there are, and refuses new ones. */
  cut(): void;
  mend(): void;
  /** The connections there are go silent, as to a machine that lost its power; new ones work. */
  silence(): void;
  close(): Promise<void>;
}

export async function cuttable(target: string): Promise<CuttableUrl> {
  const { hostname, port } = new URL(target);
  const sockets = new Set<Socket>();
  let open = true;
  const server = createServer((client) => {
    if (!open) return void client.destroy();
    const upstream = connect(Number(port), hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
    client.on('silence', () => {
      client.unpipe().pause();
      upstream.unpipe().pause();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(target);
  url.host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const cut = () => {
    open = false;
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: url.toString(),
    cut,
    mend: () => {
      open = true;
    },
    silence: () => {
      for (const socket of sockets) socket.emit('silence');
    },
    close: () => {
      cut();
      return new Promise((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
