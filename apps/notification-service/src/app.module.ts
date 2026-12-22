import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LogixCacheModule } from '@logix/cache';
import { LogixConfigModule } from '@logix/config';
import { LogixLoggerModule, LogixMetricsModule } from '@logix/logger';
import { GlobalExceptionFilter } from '@logix/errors';
import { MessagingModule } from '@logix/messaging';
import { BroadcastsModule } from './broadcasts/broadcasts.module.js';
import { DeliveriesModule } from './deliveries/deliveries.module.js';
import { EventsModule } from './events/events.module.js';
import { MailModule } from './mail/mail.module.js';
import {
  NOTIFICATION_CACHE_PREFIX,
  NOTIFICATION_UNREAD_CACHE_TTL_SECONDS,
} from './notifications/notification-cache.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { notificationConfigSchema } from './config/notification-config.schema.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DatabaseModule } from './database/database.module.js';

@Module({
  imports: [
    // Configuration with Zod validation — fails fast if env vars missing
    LogixConfigModule.forRoot({
      schema: notificationConfigSchema,
    }),

    // Structured Pino logging with correlation ID propagation
    LogixLoggerModule.forRoot({
      serviceName: 'notification-service',
    }),

    LogixMetricsModule.forRoot({
      serviceName: 'notification-service',
    }),

    // Multi-tenant distributed Redis cache (fail-open to L1 InMemoryCacheStore)
    LogixCacheModule.forRoot({
      servicePrefix: NOTIFICATION_CACHE_PREFIX,
      defaultTtlSeconds: NOTIFICATION_UNREAD_CACHE_TTL_SECONDS,
    }),

    // Service-owned database
    DatabaseModule,
    MessagingModule.forRoot({ enableProducer: true }),
    BroadcastsModule,
    DeliveriesModule,
    EventsModule,
    MailModule,
    NotificationsModule,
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
