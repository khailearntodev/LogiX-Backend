import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LogixCacheModule } from '@logix/cache';
import { LogixConfigModule } from '@logix/config';
import { LogixLoggerModule, LogixMetricsModule } from '@logix/logger';
import { GlobalExceptionFilter } from '@logix/errors';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';
import { AuthModule } from './auth/auth.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { IamModule } from './iam/iam.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';
import { AdminModule } from './admin/admin.module.js';
import { DriverUsersModule } from './driver-users/driver-users.module.js';
import { IdentityMessagingModule } from './messaging/identity-messaging.module.js';
import { identityConfigSchema } from './config/identity-config.schema.js';
import {
  IDENTITY_CACHE_PREFIX,
  IDENTITY_PERMS_CACHE_TTL_SECONDS,
} from './common/identity-cache.js';
import { NotificationRecipientsModule } from './notification-recipients/notification-recipients.module.js';
import { AgentDelegationModule } from './agent-delegation/agent-delegation.module.js';

@Module({
  imports: [
    // Configuration with Zod validation — fails fast if env vars missing
    LogixConfigModule.forRoot({
      schema: identityConfigSchema,
      envFilePath: ['apps/identity-service/.env', '.env'],
    }),

    // Structured Pino logging with correlation ID propagation
    LogixLoggerModule.forRoot({
      serviceName: 'identity-service',
    }),

    LogixMetricsModule.forRoot({
      serviceName: 'identity-service',
    }),

    // Multi-tenant distributed Redis cache (fail-open to L1 InMemoryCacheStore)
    LogixCacheModule.forRoot({
      servicePrefix: IDENTITY_CACHE_PREFIX,
      defaultTtlSeconds: IDENTITY_PERMS_CACHE_TTL_SECONDS,
    }),

    // Service-owned database
    DatabaseModule,
    IdentityMessagingModule,
    IntegrationsModule,
    AuthModule,
    OrganizationsModule,
    IamModule,
    AdminModule,
    DriverUsersModule,
    NotificationRecipientsModule,
    AgentDelegationModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Global exception filter for standardized error responses
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}
