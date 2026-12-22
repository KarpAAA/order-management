import { Injectable } from '@nestjs/common';

import { PrismaService } from '../database/prisma.service';

import { ReadinessCheck } from './readiness-check';

/** The primary: the replica and the cache have a substitute, this has none. */
@Injectable()
export class DatabaseCheck extends ReadinessCheck {
  readonly name = 'database';

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  check(): Promise<unknown> {
    return this.prisma.$queryRaw`SELECT 1`;
  }
}
