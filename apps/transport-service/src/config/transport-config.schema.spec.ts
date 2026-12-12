import { randomBytes } from 'node:crypto';
import { transportConfigSchema } from './transport-config.schema.js';

describe('Transport internal usage configuration', () => {
  const database = {
    DATABASE_URL: 'postgresql://db.example.test/test',
    JWT_SECRET: randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_JWT_SECRET: randomBytes(32).toString('hex'),
    TRIP_CANCEL_PREVIEW_SECRET: randomBytes(32).toString('hex'),
    MASTER_DATA_SERVICE_URL: 'http://localhost:3001',
    FULFILLMENT_SERVICE_URL: 'http://localhost:3004',
    ROUTE_OPTIMIZER_SERVICE_URL: 'http://optimizer.example.test',
    ROUTE_OPTIMIZER_TIMEOUT_MS: 30000,
    KAFKA_BROKERS: 'localhost:9092',
    KAFKA_CLIENT_ID: 'transport-service',
    KAFKA_GROUP_ID: 'transport-service',
    KAFKA_FULFILLMENT_TOPIC: 'fulfillment.events',
    KAFKA_TRANSPORT_TOPIC: 'transport.events',
    OUTBOX_INTERVAL_MS: 1000,
    OUTBOX_BATCH_SIZE: 10,
    OUTBOX_RETRY_BASE_MS: 1000,
    OUTBOX_RETRY_MAX_MS: 10000,
    OUTBOX_TRANSACTION_TIMEOUT_MS: 30000,
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: '123456789012345',
    CLOUDINARY_API_SECRET: 'test-cloudinary-api-secret',
    CLOUDINARY_BASE_FOLDER: 'logix-image',
    CLOUDINARY_POD_MAX_BYTES: 5242880,
    CLOUDINARY_POD_URL_TTL_SECONDS: 900,
  };
  it('requires explicit valid internal signing secret', () => {
    expect(
      transportConfigSchema.safeParse({
        ...database,
        INTERNAL_SERVICE_JWT_SECRET: undefined,
      }).success,
    ).toBe(false);
    expect(
      transportConfigSchema.safeParse({
        ...database,
        INTERNAL_SERVICE_JWT_SECRET: 'short',
      }).success,
    ).toBe(false);
    expect(
      transportConfigSchema.safeParse({
        ...database,
        INTERNAL_SERVICE_JWT_SECRET: randomBytes(32).toString('hex'),
      }).success,
    ).toBe(true);
  });

  it('requires a dedicated cancellation-preview secret', () => {
    expect(
      transportConfigSchema.safeParse({
        ...database,
        TRIP_CANCEL_PREVIEW_SECRET: '',
      }).success,
    ).toBe(false);
    expect(transportConfigSchema.safeParse(database).success).toBe(true);
  });

  it('requires explicit Cloudinary credentials (fail-fast)', () => {
    expect(
      transportConfigSchema.safeParse({
        ...database,
        CLOUDINARY_CLOUD_NAME: '',
      }).success,
    ).toBe(false);
    expect(
      transportConfigSchema.safeParse({
        ...database,
        CLOUDINARY_API_KEY: undefined,
      }).success,
    ).toBe(false);
    expect(
      transportConfigSchema.safeParse({
        ...database,
        CLOUDINARY_API_SECRET: '',
      }).success,
    ).toBe(false);
  });
});
