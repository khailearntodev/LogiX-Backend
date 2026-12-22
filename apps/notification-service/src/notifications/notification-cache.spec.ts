import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '@logix/auth';
import {
  InMemoryCacheStore,
  LogixCacheService,
  type CacheStore,
} from '@logix/cache';
import type { DomainEventEnvelope } from '@logix/messaging';
import type { PrismaService } from '../database/prisma.service.js';
import type { NotificationsGateway } from '../realtime/notifications.gateway.js';
import type { InAppDeliveryWorker } from '../deliveries/in-app-delivery.worker.js';
import { IdentityRecipientClient } from '../integrations/identity-recipient.client.js';
import { NotificationProcessor } from '../events/notification-processor.js';
import { BroadcastFanoutWorker } from '../broadcasts/broadcast-fanout.worker.js';
import { NotificationInboxService } from './notification-inbox.service.js';
import { NotificationWriterService } from './notification-writer.service.js';
import {
  NOTIFICATION_CACHE_PREFIX,
  NOTIFICATION_UNREAD_CACHE_TTL_SECONDS,
  notificationCacheKeys,
} from './notification-cache.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_1 = '33333333-3333-4333-8333-333333333333';
const USER_2 = '44444444-4444-4444-8444-444444444444';
const NOTIFICATION_ID = '55555555-5555-4555-8555-555555555555';
const WAREHOUSE_ID = '66666666-6666-4666-8666-666666666666';
const PRODUCT_A = '77777777-7777-4777-8777-777777777777';
const PRODUCT_B = '88888888-8888-4888-8888-888888888888';

function createCache(store: CacheStore = new InMemoryCacheStore()): LogixCacheService {
  return new LogixCacheService(
    {
      servicePrefix: NOTIFICATION_CACHE_PREFIX,
      defaultTtlSeconds: NOTIFICATION_UNREAD_CACHE_TTL_SECONDS,
    },
    store,
  );
}

function makeOrderPendingEvent(
  productIds: string[] = [PRODUCT_A],
): DomainEventEnvelope {
  const orderId = randomUUID();
  return {
    eventId: randomUUID(),
    eventType: 'OrderPendingStock',
    eventVersion: 1,
    occurredAt: new Date().toISOString(),
    producer: 'order-service',
    tenantId: TENANT_A,
    actorId: null,
    correlationId: randomUUID(),
    causationId: randomUUID(),
    aggregateType: 'SalesOrder',
    aggregateId: orderId,
    aggregateVersion: 2,
    payload: {
      orderId,
      warehouseId: WAREHOUSE_ID,
      pendingSince: new Date().toISOString(),
      shortageItems: productIds.map((productId) => ({
        productId,
        requestedQuantity: '10',
        availableQuantity: '2',
      })),
    },
  };
}

describe('Notification Service Distributed Cache Integration (@logix/cache)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('NotificationInboxService unreadCount cache & invalidation', () => {
    const userA: AuthenticatedUser = {
      id: USER_1,
      email: 'u1@logix.test',
      tenantId: TENANT_A,
    };
    const userB: AuthenticatedUser = {
      id: USER_1,
      email: 'u1@logix.test',
      tenantId: TENANT_B,
    };

    it('caches unreadCount (including 0), isolates tenants, and invalidates on markRead/markAllRead/archive', async () => {
      const cache = createCache();
      const tx = {
        notificationRecipient: {
          findFirst: vi.fn().mockResolvedValue({
            id: randomUUID(),
            readAt: null,
            archivedAt: null,
          }),
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 3 }),
        },
      };
      const prisma = {
        notificationRecipient: {
          count: vi
            .fn()
            // userA warm (4)
            .mockResolvedValueOnce(4)
            // userB warm (0) -> zero must also be cached
            .mockResolvedValueOnce(0)
            // after markRead -> publishUnreadCount reloads fresh (3)
            .mockResolvedValueOnce(3)
            // after markAllRead -> publishUnreadCount reloads fresh (0)
            .mockResolvedValueOnce(0)
            // after archive -> publishUnreadCount reloads fresh (0)
            .mockResolvedValueOnce(0),
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) =>
          cb(tx),
        ),
      };
      const gateway = { emitUnreadCount: vi.fn() };
      const service = new NotificationInboxService(
        prisma as unknown as PrismaService,
        gateway as unknown as NotificationsGateway,
        cache,
      );

      // 1. Warm + HIT for userA
      expect(await service.unreadCount(userA)).toEqual({ count: 4 });
      expect(await service.unreadCount(userA)).toEqual({ count: 4 });
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(1);

      // 2. Tenant isolation + caching zero value on userB
      expect(await service.unreadCount(userB)).toEqual({ count: 0 });
      expect(await service.unreadCount(userB)).toEqual({ count: 0 });
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(2);

      // 3. markRead invalidates cache BEFORE publishUnreadCount emits fresh count
      await service.markRead(userA, NOTIFICATION_ID);
      expect(gateway.emitUnreadCount).toHaveBeenLastCalledWith(TENANT_A, USER_1, 3);
      // Subsequent unreadCount hits the freshly warmed value (3) without extra DB call
      expect(await service.unreadCount(userA)).toEqual({ count: 3 });
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(3);

      // 4. markAllRead invalidates & emits 0
      await service.markAllRead(userA);
      expect(gateway.emitUnreadCount).toHaveBeenLastCalledWith(TENANT_A, USER_1, 0);
      expect(await service.unreadCount(userA)).toEqual({ count: 0 });
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(4);

      // 5. archive invalidates & reloads fresh count
      await service.archive(userA, NOTIFICATION_ID);
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(5);
    });

    it('fails open when Redis primary store throws on unreadCount', async () => {
      const brokenPrimary: CacheStore = {
        getRaw: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        setRaw: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        setIfNotExistsRaw: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        delRaw: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        ping: vi.fn().mockResolvedValue(false),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const cache = createCache(brokenPrimary);
      const prisma = {
        notificationRecipient: { count: vi.fn().mockResolvedValue(7) },
      };
      const gateway = { emitUnreadCount: vi.fn() };
      const service = new NotificationInboxService(
        prisma as unknown as PrismaService,
        gateway as unknown as NotificationsGateway,
        cache,
      );

      expect(await service.unreadCount(userA)).toEqual({ count: 7 });
      expect(prisma.notificationRecipient.count).toHaveBeenCalledTimes(1);
    });
  });

  describe('IdentityRecipientClient PERMISSION cache', () => {
    const config = {
      getOrThrow: vi.fn((key: string) => {
        const values: Record<string, unknown> = {
          IDENTITY_SERVICE_URL: 'http://identity.example.test',
          INTERNAL_SERVICE_JWT_SECRET: 's'.repeat(32),
          IDENTITY_REQUEST_TIMEOUT_MS: 5000,
        };
        return values[key];
      }),
    } as unknown as ConfigService;

    it('caches PERMISSION lookups per tenant and bypasses cache for explicit snapshotAt or non-PERMISSION audiences', async () => {
      const cache = createCache();
      const fetchMock = vi
        .fn()
        // 1st call: TENANT_A PERMISSION
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ userIds: [USER_1], nextCursor: null, hasMore: false }),
        })
        // 2nd call: TENANT_B PERMISSION (isolated)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ userIds: [USER_2], nextCursor: null, hasMore: false }),
        })
        // 3rd call: TENANT_A PERMISSION with explicit snapshotAt -> bypasses cache
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            userIds: [USER_1, USER_2],
            nextCursor: null,
            hasMore: false,
          }),
        })
        // 4th call: USERS audience -> never cached
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ userIds: [USER_1], nextCursor: null, hasMore: false }),
        });
      globalThis.fetch = fetchMock as typeof fetch;

      const client = new IdentityRecipientClient(config, cache);

      expect(
        await client.resolve(TENANT_A, {
          kind: 'PERMISSION',
          code: 'order:sales-order:read',
        }),
      ).toEqual([USER_1]);
      // Cache HIT -> no second HTTP request
      expect(
        await client.resolve(TENANT_A, {
          kind: 'PERMISSION',
          code: 'order:sales-order:read',
        }),
      ).toEqual([USER_1]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Different tenant -> cache MISS
      expect(
        await client.resolve(TENANT_B, {
          kind: 'PERMISSION',
          code: 'order:sales-order:read',
        }),
      ).toEqual([USER_2]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Explicit snapshotAt -> bypasses cache
      expect(
        await client.resolve(
          TENANT_A,
          { kind: 'PERMISSION', code: 'order:sales-order:read' },
          { snapshotAt: '2026-12-22T00:00:00.000Z' },
        ),
      ).toEqual([USER_1, USER_2]);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // USERS audience -> bypasses cache
      expect(
        await client.resolve(TENANT_A, { kind: 'USERS', userIds: [USER_1] }),
      ).toEqual([USER_1]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
  });

  describe('NotificationProcessor unread invalidation & cooldown lock', () => {
    it('invalidates recipient unread counts when APPLIED and suppresses burst duplicates when ALERT_COOLDOWN_SECONDS > 0', async () => {
      const cache = createCache();
      await cache.set(TENANT_A, notificationCacheKeys.unreadCount(USER_1), 5, 180);
      await cache.set(TENANT_A, notificationCacheKeys.unreadCount(USER_2), 2, 180);

      const inboxUpsert = vi.fn().mockResolvedValue({});
      const tx = {
        inboxEvent: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({}),
        },
        notification: {
          create: vi.fn().mockResolvedValue({
            id: NOTIFICATION_ID,
            createdAt: new Date(),
          }),
        },
        notificationRecipient: {
          createMany: vi.fn().mockResolvedValue({ count: 2 }),
          findMany: vi
            .fn()
            .mockResolvedValue([{ id: randomUUID() }, { id: randomUUID() }]),
        },
        notificationDelivery: {
          createMany: vi.fn().mockResolvedValue({ count: 2 }),
        },
      };
      const prisma = {
        inboxEvent: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: inboxUpsert,
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) =>
          cb(tx),
        ),
      };
      const recipients = {
        resolve: vi.fn().mockResolvedValue([USER_1, USER_2]),
      };
      const deliveryWorker = { wakeUp: vi.fn() };
      const config = {
        get: vi.fn((key: string) => (key === 'ALERT_COOLDOWN_SECONDS' ? 300 : undefined)),
      } as unknown as ConfigService;

      const processor = new NotificationProcessor(
        prisma as unknown as PrismaService,
        recipients as unknown as IdentityRecipientClient,
        deliveryWorker as unknown as InAppDeliveryWorker,
        new NotificationWriterService(),
        cache,
        config,
      );

      // 1. First OrderPendingStock for PRODUCT_A -> acquires cooldown, persists, invalidates both users' unread cache
      const first = await processor.handle(makeOrderPendingEvent([PRODUCT_A]));
      expect(first.outcome).toBe('APPLIED');
      expect(await cache.get(TENANT_A, notificationCacheKeys.unreadCount(USER_1))).toBeNull();
      expect(await cache.get(TENANT_A, notificationCacheKeys.unreadCount(USER_2))).toBeNull();
      expect(deliveryWorker.wakeUp).toHaveBeenCalledTimes(1);

      // 2. Second OrderPendingStock for same (WAREHOUSE_ID, PRODUCT_A) within 300s -> suppressed
      const suppressed = await processor.handle(makeOrderPendingEvent([PRODUCT_A]));
      expect(suppressed.outcome).toBe('SUPPRESSED_COOLDOWN');
      expect(inboxUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            outcome: 'SUPPRESSED_COOLDOWN',
            errorCode: 'COOLDOWN_ACTIVE',
          }),
        }),
      );
      expect(recipients.resolve).toHaveBeenCalledTimes(1);

      // 3. New shortage containing both PRODUCT_A (cooling) and PRODUCT_B (fresh) -> NOT suppressed
      const partialNew = await processor.handle(
        makeOrderPendingEvent([PRODUCT_A, PRODUCT_B]),
      );
      expect(partialNew.outcome).toBe('APPLIED');
      expect(recipients.resolve).toHaveBeenCalledTimes(2);
    });
  });

  describe('BroadcastFanoutWorker unread invalidation', () => {
    it('invalidates unread count cache for every fanned-out recipient chunk', async () => {
      const cache = createCache();
      await cache.set(TENANT_A, notificationCacheKeys.unreadCount(USER_1), 1, 180);
      await cache.set(TENANT_A, notificationCacheKeys.unreadCount(USER_2), 3, 180);

      const broadcastId = randomUUID();
      const tx = {
        notificationBroadcast: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        notificationRecipient: {
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
          findMany: vi.fn().mockResolvedValue([{ id: randomUUID() }]),
        },
        notificationDelivery: {
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        notificationBroadcast: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) =>
          cb(tx),
        ),
      };
      const recipients = {
        resolvePage: vi.fn().mockResolvedValue({
          userIds: [USER_1, USER_2],
          nextCursor: null,
          hasMore: false,
        }),
      };
      const deliveryWorker = { wakeUp: vi.fn() };
      const config = {
        get: vi.fn((key: string) => {
          if (key === 'MAX_BROADCAST_RECIPIENTS') return 100;
          if (key === 'BROADCAST_FANOUT_BATCH_SIZE') return 1;
          return undefined;
        }),
      } as unknown as ConfigService;

      const worker = new BroadcastFanoutWorker(
        prisma as unknown as PrismaService,
        recipients as unknown as IdentityRecipientClient,
        new NotificationWriterService(),
        config,
        deliveryWorker as unknown as InAppDeliveryWorker,
        cache,
      );

      const event: DomainEventEnvelope = {
        eventId: randomUUID(),
        eventType: 'NotificationBroadcastRequested',
        eventVersion: 1,
        occurredAt: new Date().toISOString(),
        producer: 'notification-service',
        tenantId: TENANT_A,
        actorId: USER_1,
        correlationId: randomUUID(),
        causationId: randomUUID(),
        aggregateType: 'NotificationBroadcast',
        aggregateId: broadcastId,
        aggregateVersion: 1,
        payload: {
          broadcastId,
          notificationId: NOTIFICATION_ID,
          tenantId: TENANT_A,
          actorId: USER_1,
          audience: { kind: 'ALL' },
          snapshotAt: new Date().toISOString(),
          requestedAt: new Date().toISOString(),
        },
      };

      const result = await worker.handle(event);
      expect(result).toEqual({ outcome: 'READY', resolvedCount: 2 });
      expect(await cache.get(TENANT_A, notificationCacheKeys.unreadCount(USER_1))).toBeNull();
      expect(await cache.get(TENANT_A, notificationCacheKeys.unreadCount(USER_2))).toBeNull();
    });
  });
});
