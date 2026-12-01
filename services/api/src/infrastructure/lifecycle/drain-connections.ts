import type { ShutdownState } from './shutdown-state';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * While the process stops, every answer says `Connection: close`. A server that closes takes
 * no new connection but keeps the ones that are in use, and a client that always has a next
 * request, as a proxy does, would hold it open until the drain is over. The header ends the
 * connection after an answer that is good; a 503 would be an error the client has to see.
 */
export function drainConnections(state: ShutdownState) {
  const unanswered = new Set<ServerResponse>();
  const closeAfter = (res: ServerResponse): void => {
    if (!res.headersSent) res.setHeader('Connection', 'close');
  };
  state.onBegin(() => {
    unanswered.forEach(closeAfter);
  });
  return (_req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    if (state.draining) {
      closeAfter(res);
    } else {
      unanswered.add(res);
      res.once('close', () => unanswered.delete(res));
    }
    next();
  };
}
