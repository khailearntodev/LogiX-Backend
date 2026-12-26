import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { Logger } from '@logix/logger';
import { AppModule } from './app.module.js';
import { NotificationProxyMiddleware } from './proxy/notification-proxy.middleware.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });

  const trustProxyRaw = process.env.TRUST_PROXY;
  if (trustProxyRaw !== undefined) {
    app.set(
      'trust proxy',
      trustProxyRaw === 'true'
        ? true
        : trustProxyRaw === 'false'
          ? false
          : Number(trustProxyRaw) || 1,
    );
  } else if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }

  // Allow Base64 organization logos (<= 500 KB raw -> ~700 KB encoded) with safe 1 MB ceiling
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '1mb' });

  // Disable etag generation to prevent 304 empty body responses on cross-origin fetch
  app.set('etag', false);

  // Use Pino as the application-wide logger
  app.useLogger(app.get(Logger));

  app.use(cookieParser());

  // Cấu hình CORS để Frontend (Next.js) gửi Request & Cookie an toàn
  const corsOrigins = (process.env.FRONTEND_URL || 'http://localhost:3009')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'Origin',
      'x-tenant-id',
      'X-Tenant-Id',
      'x-correlation-id',
      'X-Correlation-Id',
      'x-request-id',
      'X-Request-Id',
      'Idempotency-Key',
    ],
  });

  // Enable graceful shutdown hooks (important for K8s SIGTERM)
  app.enableShutdownHooks();

  const notificationProxy = app.get(NotificationProxyMiddleware);
  app.getHttpServer().on('upgrade', notificationProxy.upgrade.bind(notificationProxy));

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  // Gateway ready on port 3000
  console.log(`[LogiX API Gateway] đang chạy tại port ${port}`);
}
await bootstrap();
