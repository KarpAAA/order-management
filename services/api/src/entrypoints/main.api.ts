import 'reflect-metadata';

import { appConfig, type AppConfig } from '@config/configuration';

import { ApiModule } from './api.module';
import { start } from './bootstrap';
import { configureApi } from './configure-api';

start(ApiModule, {
  port: (app) => app.get<AppConfig>(appConfig.KEY).port,
  setup: configureApi,
});
