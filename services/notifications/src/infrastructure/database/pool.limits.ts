import type { Socket } from 'node:net';
import type { Pool, PoolClient } from 'pg';

/** A server that does not answer a connection is not there. `pg` waits without a limit. */
export const CONNECT_TIMEOUT_MS = 3000;

/** A statement that got no byte back for so long. Above it a statement is work for a batch. */
export const SILENCE_MS = 15_000;

/** What `pg` does not declare: the connection under a client, and its messages. */
interface Wire {
  connection: {
    stream: Socket;
    on(message: 'readyForQuery', listener: () => void): void;
  };
}

/**
 * Ends a connection whose statement is not answered (docs/adr/0034). A machine that lost its
 * power sends nothing, so TCP goes on sending for a quarter of an hour, and the connection is a
 * place of the pool all that time: with the last place gone the process answers nothing, beside
 * a database that is well. A transaction that only pauses has no statement under way, and is
 * left alone.
 */
export function limitSilence(pool: Pool, silenceMs = SILENCE_MS): void {
  pool.on('connect', (client: PoolClient) => {
    const { connection } = client as unknown as Wire;
    const { stream } = connection;
    let answered = stream.bytesWritten;
    connection.on('readyForQuery', () => {
      answered = stream.bytesWritten;
    });
    const onSilence = () => {
      if (stream.bytesWritten > answered) {
        stream.destroy(new Error('Connection terminated: a statement was not answered'));
      } else {
        stream.setTimeout(silenceMs);
      }
    };
    stream.setTimeout(silenceMs, onSilence);
  });
}
