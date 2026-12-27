import {
  Module,
  NestModule,
  MiddlewareConsumer,
  RequestMethod,
} from '@nestjs/common';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD, APP_FILTER } from '@nestjs/core';
import { LogixConfigModule } from '@logix/config';
import { LogixLoggerModule, LogixMetricsModule } from '@logix/logger';
import { GlobalExceptionFilter } from '@logix/errors';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthProxyMiddleware } from './proxy/auth-proxy.middleware.js';
import { AgentProxyMiddleware } from './proxy/agent-proxy.middleware.js';
import { InventoryProxyMiddleware } from './proxy/inventory-proxy.middleware.js';
import { MasterDataProxyMiddleware } from './proxy/master-data-proxy.middleware.js';
import { OrderProxyMiddleware } from './proxy/order-proxy.middleware.js';
import { gatewayConfigSchema } from './config/gateway-config.schema.js';
import { FulfillmentProxyMiddleware } from './proxy/fulfillment-proxy.middleware.js';
import { TransportProxyMiddleware } from './proxy/transport-proxy.middleware.js';
import { ForecastProxyMiddleware } from './proxy/forecast-proxy.middleware.js';
import { AuditProxyMiddleware } from './proxy/audit-proxy.middleware.js';
import { NotificationProxyMiddleware } from './proxy/notification-proxy.middleware.js';

const parsedThrottleLimit = Number.parseInt(process.env.THROTTLE_LIMIT ?? '80', 10);
const throttleLimit =
  Number.isFinite(parsedThrottleLimit) && parsedThrottleLimit > 0 ? parsedThrottleLimit : 80;

@Module({
  imports: [
    LogixConfigModule.forRoot({
      schema: gatewayConfigSchema,
    }),

    LogixLoggerModule.forRoot({
      serviceName: 'api-gateway',
    }),

    LogixMetricsModule.forRoot({
      serviceName: 'api-gateway',
    }),

    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 60000,
        limit: throttleLimit,
      },
    ]),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    NotificationProxyMiddleware,
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(TransportProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/trips', method: RequestMethod.ALL },
        { path: 'api/v1/trips/*', method: RequestMethod.ALL },
        { path: 'api/v1/driver/trips', method: RequestMethod.ALL },
        { path: 'api/v1/driver/trips/*', method: RequestMethod.ALL },
      );
    consumer
      .apply(FulfillmentProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/shipments', method: RequestMethod.ALL },
        { path: 'api/v1/shipments/*', method: RequestMethod.ALL },
      );
    // Chuyển hướng các request Identity sang identity-service
    consumer
      .apply(AuthProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/auth', method: RequestMethod.ALL },
        { path: 'api/v1/auth/*', method: RequestMethod.ALL },
        { path: 'api/v1/iam', method: RequestMethod.ALL },
        { path: 'api/v1/iam/*', method: RequestMethod.ALL },
        { path: 'api/v1/admin', method: RequestMethod.ALL },
        { path: 'api/v1/admin/*', method: RequestMethod.ALL },
      );

    // Chuyển hướng các request /api/v1/inventory sang inventory-service
    consumer
      .apply(InventoryProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/inventory', method: RequestMethod.ALL },
        { path: 'api/v1/inventory/*', method: RequestMethod.ALL },
      );
    consumer
      .apply(MasterDataProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/customers', method: RequestMethod.ALL },
        { path: 'api/v1/customers/*', method: RequestMethod.ALL },
        { path: 'api/v1/products', method: RequestMethod.ALL },
        { path: 'api/v1/products/*', method: RequestMethod.ALL },
        { path: 'api/v1/warehouses', method: RequestMethod.ALL },
        { path: 'api/v1/warehouses/*', method: RequestMethod.ALL },
        { path: 'api/v1/vehicles', method: RequestMethod.ALL },
        { path: 'api/v1/vehicles/*', method: RequestMethod.ALL },
        { path: 'api/v1/drivers', method: RequestMethod.ALL },
        { path: 'api/v1/drivers/*', method: RequestMethod.ALL },
      );

    consumer
      .apply(AgentProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/agent', method: RequestMethod.ALL },
        { path: 'api/v1/agent/*', method: RequestMethod.ALL },
      );
    consumer
      .apply(OrderProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/orders', method: RequestMethod.ALL },
        { path: 'api/v1/orders/*', method: RequestMethod.ALL },
      );
    consumer
      .apply(ForecastProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/forecast', method: RequestMethod.ALL },
        { path: 'api/v1/forecast/*', method: RequestMethod.ALL },
      );
    // Chỉ cho phép truy vấn đọc (GET) sang audit-service (BR-AUD-002)
    consumer
      .apply(AuditProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/audit-logs', method: RequestMethod.GET },
        { path: 'api/v1/audit-logs/*', method: RequestMethod.GET },
      );
    consumer
      .apply(NotificationProxyMiddleware)
      .forRoutes(
        { path: 'api/v1/notifications', method: RequestMethod.ALL },
        { path: 'api/v1/notifications/*', method: RequestMethod.ALL },
        { path: 'ws/notifications', method: RequestMethod.ALL },
        { path: 'ws/notifications/*', method: RequestMethod.ALL },
      );
  }
}
