import {
  databaseConfigSchema,
  kafkaConfigSchema,
  outboxConfigSchema,
  redisConfigSchema,
} from '@logix/config';
import { z } from 'zod';

export const identityConfigSchema = databaseConfigSchema
  .merge(kafkaConfigSchema)
  .merge(outboxConfigSchema)
  .merge(redisConfigSchema)
  .extend({
    JWT_SECRET: z.string().min(32),
    INTERNAL_SERVICE_JWT_SECRET: z.string().min(32),
    FRONTEND_URL: z.string().url(),
    KAFKA_IDENTITY_TOPIC: z.string().min(1),
    NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3007'),
    NOTIFICATION_REQUEST_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .max(60_000)
      .default(10_000),
  });

export type IdentityConfig = z.infer<typeof identityConfigSchema>;
