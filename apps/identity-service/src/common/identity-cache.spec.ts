import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  InMemoryCacheStore,
  LogixCacheService,
  type CacheStore,
} from '@logix/cache';
import type { PrismaService } from '../database/prisma.service.js';
import { RolesService } from '../iam/services/roles.service.js';
import { OrganizationService } from '../organizations/services/organization.service.js';
import { AdminUsersService } from '../admin/services/admin-users.service.js';
import { identityConfigSchema } from '../config/identity-config.schema.js';
import {
  IDENTITY_CACHE_PREFIX,
  IDENTITY_PERMS_CACHE_TTL_SECONDS,
  identityCacheKeys,
} from './identity-cache.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_1 = '33333333-3333-4333-8333-333333333333';
const USER_2 = '44444444-4444-4444-8444-444444444444';
const ADMIN_USER = '55555555-5555-4555-8555-555555555555';
const ROLE_ID = '66666666-6666-4666-8666-666666666666';
const PERM_ID = '77777777-7777-4777-8777-777777777777';
const MEMBER_ID = '88888888-8888-4888-8888-888888888888';

function createCache(store: CacheStore = new InMemoryCacheStore()): LogixCacheService {
  return new LogixCacheService(
    {
      servicePrefix: IDENTITY_CACHE_PREFIX,
      defaultTtlSeconds: IDENTITY_PERMS_CACHE_TTL_SECONDS,
    },
    store,
  );
}

describe('Identity Service Distributed Cache Integration (@logix/cache)', () => {
  describe('identityConfigSchema REDIS_URL validation', () => {
    const baseValid = {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/identity',
      KAFKA_BROKERS: 'localhost:9092',
      KAFKA_CLIENT_ID: 'identity-service',
      KAFKA_ORDER_TOPIC: 'logix.order.events.v1',
      KAFKA_INVENTORY_TOPIC: 'logix.inventory.events.v1',
      KAFKA_IDENTITY_TOPIC: 'logix.identity.events.v1',
      OUTBOX_INTERVAL_MS: 500,
      OUTBOX_BATCH_SIZE: 50,
      OUTBOX_RETRY_BASE_MS: 1000,
      OUTBOX_RETRY_MAX_MS: 60000,
      OUTBOX_TRANSACTION_TIMEOUT_MS: 5000,
      JWT_SECRET: 'j'.repeat(32),
      INTERNAL_SERVICE_JWT_SECRET: 'a'.repeat(32),
      FRONTEND_URL: 'http://localhost:3009',
    };

    it('accepts omitted or valid REDIS_URL and rejects invalid scheme', () => {
      expect(identityConfigSchema.safeParse(baseValid).success).toBe(true);
      expect(
        identityConfigSchema.safeParse({
          ...baseValid,
          REDIS_URL: 'redis://redis:6379',
        }).success,
      ).toBe(true);
      expect(
        identityConfigSchema.safeParse({
          ...baseValid,
          REDIS_URL: 'http://redis:6379',
        }).success,
      ).toBe(false);
    });
  });

  describe('RolesService permissions & active tenant caching', () => {
    it('caches getEffectivePermissions per (tenantId, userId), isolates tenants, and invalidates on updateRolePermissions/assignMemberRoles', async () => {
      const cache = createCache();
      const tx = {
        rolePermission: {
          findMany: vi.fn().mockResolvedValue([]),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        userRole: {
          findMany: vi.fn().mockResolvedValue([]),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        userTenant: {
          update: vi.fn().mockResolvedValue({}),
        },
      };
      const prisma = {
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: USER_1,
            status: 'ACTIVE',
            isSuperAdmin: false,
            deletedAt: null,
          }),
        },
        userTenant: {
          findFirst: vi.fn().mockResolvedValue({
            id: MEMBER_ID,
            userId: USER_1,
            tenantId: TENANT_A,
            role: 'MEMBER',
            status: 'ACTIVE',
            deletedAt: null,
          }),
        },
        userRole: {
          findMany: vi
            .fn()
            // 1. getEffectivePermissions(USER_1, TENANT_A)
            .mockResolvedValueOnce([
              {
                role: {
                  code: 'DISPATCHER',
                  rolePermissions: [
                    { permission: { code: 'order:sales-order:read', deletedAt: null } },
                  ],
                },
              },
            ])
            // 2. getEffectivePermissions(USER_1, TENANT_B) -> isolated
            .mockResolvedValueOnce([
              {
                role: {
                  code: 'VIEWER',
                  rolePermissions: [
                    { permission: { code: 'inventory:stock:read', deletedAt: null } },
                  ],
                },
              },
            ])
            // 3. updateRolePermissions affected users lookup
            .mockResolvedValueOnce([{ userId: USER_1 }, { userId: USER_2 }])
            // 4. getEffectivePermissions(USER_1, TENANT_A) after invalidation
            .mockResolvedValueOnce([
              {
                role: {
                  code: 'DISPATCHER',
                  rolePermissions: [
                    { permission: { code: 'order:sales-order:confirm', deletedAt: null } },
                  ],
                },
              },
            ])
            // 5. getEffectivePermissions(USER_1, TENANT_A) after assignMemberRoles invalidation
            .mockResolvedValueOnce([
              {
                role: {
                  code: 'ADMIN',
                  rolePermissions: [
                    { permission: { code: 'iam:role:manage', deletedAt: null } },
                  ],
                },
              },
            ]),
        },
        role: {
          findFirst: vi.fn().mockResolvedValue({
            id: ROLE_ID,
            tenantId: TENANT_A,
            code: 'DISPATCHER',
            name: 'Điều phối',
            version: 1n,
          }),
          findMany: vi.fn().mockResolvedValue([
            { id: ROLE_ID, tenantId: TENANT_A, code: 'ADMIN', name: 'Admin' },
          ]),
        },
        permission: {
          findMany: vi.fn().mockResolvedValue([
            { id: PERM_ID, code: 'order:sales-order:confirm' },
          ]),
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) =>
          cb(tx),
        ),
      };

      const service = new RolesService(
        prisma as unknown as PrismaService,
        undefined,
        cache,
      );

      // 1. Warm & HIT on TENANT_A
      const first = await service.getEffectivePermissions(USER_1, TENANT_A);
      const second = await service.getEffectivePermissions(USER_1, TENANT_A);
      expect(first.permissions).toEqual(['order:sales-order:read']);
      expect(second.permissions).toEqual(['order:sales-order:read']);
      expect(prisma.userRole.findMany).toHaveBeenCalledTimes(1);

      // 2. Cross-tenant isolation on TENANT_B
      const tenantBPerms = await service.getEffectivePermissions(USER_1, TENANT_B);
      expect(tenantBPerms.permissions).toEqual(['inventory:stock:read']);
      expect(prisma.userRole.findMany).toHaveBeenCalledTimes(2);

      // 3. Seed USER_2 cache to verify updateRolePermissions invalidates all holders of ROLE_ID
      await cache.set(TENANT_A, identityCacheKeys.userPermissions(USER_2), first, 120);
      await service.updateRolePermissions(TENANT_A, ROLE_ID, [PERM_ID], ADMIN_USER);
      expect(await cache.get(TENANT_A, identityCacheKeys.userPermissions(USER_1))).toBeNull();
      expect(await cache.get(TENANT_A, identityCacheKeys.userPermissions(USER_2))).toBeNull();

      const afterRoleUpdate = await service.getEffectivePermissions(USER_1, TENANT_A);
      expect(afterRoleUpdate.permissions).toEqual(['order:sales-order:confirm']);

      // 4. assignMemberRoles invalidates target user's permissions
      await service.assignMemberRoles(TENANT_A, USER_1, [ROLE_ID], ADMIN_USER);
      expect(await cache.get(TENANT_A, identityCacheKeys.userPermissions(USER_1))).toBeNull();

      const afterAssign = await service.getEffectivePermissions(USER_1, TENANT_A);
      expect(afterAssign.permissions).toEqual(['iam:role:manage']);
    });

    it('never caches ForbiddenException/NotFoundException and fails open on Redis error', async () => {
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
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: USER_1,
            status: 'ACTIVE',
            isSuperAdmin: false,
            deletedAt: null,
          }),
        },
        userTenant: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
              id: MEMBER_ID,
              userId: USER_1,
              tenantId: TENANT_A,
              role: 'OWNER',
              status: 'ACTIVE',
              deletedAt: null,
            }),
        },
        tenant: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ id: TENANT_A }),
        },
      };
      const service = new RolesService(
        prisma as unknown as PrismaService,
        undefined,
        cache,
      );

      await expect(
        service.getEffectivePermissions(USER_1, TENANT_A),
      ).rejects.toBeInstanceOf(ForbiddenException);

      // Next call retries DB (denial was not cached) and succeeds despite broken Redis
      const ownerPerms = await service.getEffectivePermissions(USER_1, TENANT_A);
      expect(ownerPerms.permissions).toEqual(['*']);

      // resolveTenantId never caches missing tenant, then caches active tenant
      await expect(
        service.resolveTenantId({ id: USER_1, email: 'a@b.c', tenantId: TENANT_A, displayName: 'Test', status: 'ACTIVE' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(
        await service.resolveTenantId({ id: USER_1, email: 'a@b.c', tenantId: TENANT_A, displayName: 'Test', status: 'ACTIVE' }),
      ).toBe(TENANT_A);
      expect(
        await service.resolveTenantId({ id: USER_1, email: 'a@b.c', tenantId: TENANT_A, displayName: 'Test', status: 'ACTIVE' }),
      ).toBe(TENANT_A);
      expect(prisma.tenant.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('OrganizationService AI instructions & member permission invalidation', () => {
    it('caches AI instructions with Date revival, still enforces membership on HIT, and invalidates on update/reset', async () => {
      const cache = createCache();
      const updatedAt = new Date('2026-12-20T10:00:00.000Z');
      const tenantRecord = {
        id: TENANT_A,
        status: 'ACTIVE',
        deletedAt: null,
        aiCustomInstructions: 'Luôn ưu tiên kho miền Nam.',
        aiInstructionsEnabled: true,
        aiInstructionsUpdatedAt: updatedAt,
        aiInstructionsUpdatedBy: USER_1,
        aiInstructionsUpdatedByUser: {
          id: USER_1,
          displayName: 'Admin A',
          email: 'admin@logix.test',
        },
        version: 2n,
      };
      const prisma = {
        user: {
          findFirst: vi.fn().mockResolvedValue({ isSuperAdmin: false }),
        },
        userTenant: {
          findFirst: vi
            .fn()
            // 1. Authorized USER_1 -> cache MISS -> full query
            .mockResolvedValueOnce({ id: MEMBER_ID, tenant: tenantRecord })
            // 2. Authorized USER_1 -> cache HIT -> lightweight membership check passes
            .mockResolvedValueOnce({ id: MEMBER_ID })
            // 3. Unauthorized USER_2 -> cache HIT -> lightweight membership check fails
            .mockResolvedValueOnce(null)
            // 4. updateTenantAiInstructions membership check
            .mockResolvedValueOnce({ id: MEMBER_ID, tenant: tenantRecord })
            // 5. resetTenantAiInstructions membership check
            .mockResolvedValueOnce({ id: MEMBER_ID, tenant: tenantRecord }),
        },
        tenant: {
          update: vi.fn().mockResolvedValue({
            ...tenantRecord,
            aiCustomInstructions: 'Chỉ dẫn mới',
            version: 3n,
          }),
        },
      };
      const rolesService = {
        getEffectivePermissions: vi.fn().mockResolvedValue({
          isSuperAdmin: false,
          isOwner: true,
          isAdmin: true,
          roles: ['OWNER'],
          permissions: ['*'],
        }),
      };

      const service = new OrganizationService(
        prisma as unknown as PrismaService,
        rolesService as unknown as RolesService,
        cache,
      );

      // 1. Warm cache
      const first = await service.getTenantAiInstructions(USER_1, TENANT_A);
      expect(first.customInstructions).toBe('Luôn ưu tiên kho miền Nam.');
      expect(first.updatedAt).toBeInstanceOf(Date);

      // 2. Cache HIT revives updatedAt Date
      const second = await service.getTenantAiInstructions(USER_1, TENANT_A);
      expect(second.customInstructions).toBe('Luôn ưu tiên kho miền Nam.');
      expect(second.updatedAt).toBeInstanceOf(Date);
      expect(second.updatedAt?.toISOString()).toBe(updatedAt.toISOString());

      // 3. Unauthorized outsider still blocked even when cache is warm
      await expect(
        service.getTenantAiInstructions(USER_2, TENANT_A),
      ).rejects.toBeInstanceOf(NotFoundException);

      // 4. updateTenantAiInstructions invalidates cache
      await service.updateTenantAiInstructions(USER_1, TENANT_A, {
        customInstructions: 'Chỉ dẫn mới',
      });
      expect(await cache.get(TENANT_A, identityCacheKeys.aiInstructions())).toBeNull();

      // 5. resetTenantAiInstructions invalidates cache
      await cache.set(TENANT_A, identityCacheKeys.aiInstructions(), first, 300);
      await service.resetTenantAiInstructions(USER_1, TENANT_A);
      expect(await cache.get(TENANT_A, identityCacheKeys.aiInstructions())).toBeNull();
    });

    it('invalidates cached permissions across all tenants when AdminUsersService locks a user', async () => {
      const cache = createCache();
      const samplePerms = {
        isSuperAdmin: false,
        isOwner: false,
        isAdmin: false,
        roles: ['MEMBER'],
        permissions: ['order:sales-order:read'],
      };
      await cache.set(TENANT_A, identityCacheKeys.userPermissions(USER_1), samplePerms, 120);
      await cache.set(TENANT_B, identityCacheKeys.userPermissions(USER_1), samplePerms, 120);

      const tx = {
        user: {
          update: vi.fn().mockResolvedValue({
            id: USER_1,
            email: 'u1@logix.test',
            displayName: 'User 1',
            phoneNumber: null,
            avatarUrl: null,
            status: 'LOCKED',
            isSuperAdmin: false,
            lastLoginAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            _count: { userTenants: 2 },
          }),
        },
        session: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        user: {
          findFirst: vi.fn().mockResolvedValue({
            id: USER_1,
            status: 'ACTIVE',
            isSuperAdmin: false,
          }),
        },
        userTenant: {
          findMany: vi
            .fn()
            .mockResolvedValue([{ tenantId: TENANT_A }, { tenantId: TENANT_B }]),
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) =>
          cb(tx),
        ),
      };

      const adminUsers = new AdminUsersService(
        prisma as unknown as PrismaService,
        cache,
      );
      await adminUsers.updateUserStatus(USER_1, { status: 'LOCKED' }, ADMIN_USER);

      expect(await cache.get(TENANT_A, identityCacheKeys.userPermissions(USER_1))).toBeNull();
      expect(await cache.get(TENANT_B, identityCacheKeys.userPermissions(USER_1))).toBeNull();
    });
  });
});
