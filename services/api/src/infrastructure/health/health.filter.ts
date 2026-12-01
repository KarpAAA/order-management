import { Catch, ServiceUnavailableException } from '@nestjs/common';

import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { ServerResponse } from 'node:http';

/**
 * A process that is not ready answers 503 with what is down, and that is no error: it is asked
 * every few seconds, and the filter of the API would log each answer as one.
 */
@Catch(ServiceUnavailableException)
export class HealthFilter implements ExceptionFilter<ServiceUnavailableException> {
  catch(err: ServiceUnavailableException, host: ArgumentsHost): void {
    host
      .switchToHttp()
      .getResponse<ServerResponse>()
      .writeHead(503, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(err.getResponse()));
  }
}
