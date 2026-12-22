import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LogixCacheModule } from '@logix/cache';
import { LogixConfigModule } from '@logix/config';
import { masterDataConfigSchema } from './config/master-data-config.schema.js';
import { LogixLoggerModule, LogixMetricsModule } from '@logix/logger';
import { GlobalExceptionFilter } from '@logix/errors';
import { DatabaseModule } from './database/database.module.js';
import { AuthModule } from './auth/auth.module.js';
import { MasterDataModule } from './master-data/master-data.module.js';
import {
  MASTER_DATA_CACHE_PREFIX,
  MASTER_DATA_CACHE_TTL_SECONDS,
} from './master-data/common/master-data-cache.js';

@Module({
  imports: [
    // Configuration with Zod validation — fails fast if env vars missing
    LogixConfigModule.forRoot({
      schema: masterDataConfigSchema,
    }),

    // Structured Pino logging with correlation ID propagation
    LogixLoggerModule.forRoot({
      serviceName: 'master-data-service',
    }),

    LogixMetricsModule.forRoot({
      serviceName: 'master-data-service',
    }),

    // Multi-tenant distributed Redis cache (fail-open to L1 InMemoryCacheStore)
    LogixCacheModule.forRoot({
      servicePrefix: MASTER_DATA_CACHE_PREFIX,
      defaultTtlSeconds: MASTER_DATA_CACHE_TTL_SECONDS,
    }),

    // Service-owned database
    DatabaseModule,
    AuthModule,
    MasterDataModule,
  ],
  providers: [
    // Global exception filter for standardized error responses
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}
