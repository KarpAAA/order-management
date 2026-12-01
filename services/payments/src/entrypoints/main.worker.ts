import 'reflect-metadata';

import { start } from './bootstrap';
import { WorkerModule } from './worker.module';

start(WorkerModule);
