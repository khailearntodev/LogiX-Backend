import { NotFoundException } from '@nestjs/common';
import {
  InMemoryCacheStore,
  LogixCacheService,
  type CacheStore,
} from '@logix/cache';
import { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { ProductService } from '../products/services/product.service.js';
import { WarehouseService } from '../warehouses/services/warehouse.service.js';
import { CustomerService } from '../customers/services/customer.service.js';
import { CustomerAddressService } from '../customers/services/customer-address.service.js';
import { VehicleService } from '../vehicles/services/vehicle.service.js';
import { DriverService } from '../drivers/driver.service.js';
import { DriverLinkService } from '../drivers/driver-link.service.js';
import type { IdentityDriverClient } from '../drivers/identity-driver.client.js';
import type { TransportDriverClient } from '../drivers/transport-driver.client.js';
import { RecordStatus } from './master-data.constants.js';
import {
  MASTER_DATA_CACHE_PREFIX,
  MASTER_DATA_CACHE_TTL_SECONDS,
} from './master-data-cache.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ID_1 = '33333333-3333-4333-8333-333333333333';
const ID_2 = '44444444-4444-4444-8444-444444444444';
const CUSTOMER_A = '55555555-5555-4555-8555-555555555555';
const CUSTOMER_B = '66666666-6666-4666-8666-666666666666';
const USER_A = '77777777-7777-4777-8777-777777777777';
const USER_B = '88888888-8888-4888-8888-888888888888';

function createCache(store: CacheStore = new InMemoryCacheStore()): LogixCacheService {
  return new LogixCacheService(
    {
      servicePrefix: MASTER_DATA_CACHE_PREFIX,
      defaultTtlSeconds: MASTER_DATA_CACHE_TTL_SECONDS,
    },
    store,
  );
}

describe('Master Data Distributed Cache Integration (@logix/cache)', () => {
  const createdAt = new Date('2026-10-01T08:00:00.000Z');
  const updatedAt = new Date('2026-10-02T09:30:00.000Z');

  describe('ProductService caching & invalidation', () => {
    function productRow(overrides: Record<string, unknown> = {}) {
      return {
        id: ID_1,
        tenantId: TENANT_A,
        sku: 'SKU-001',
        name: 'Gạo ST25 25kg',
        baseUnit: 'BAO',
        weight: new Prisma.Decimal('25.000'),
        volume: new Prisma.Decimal('0.040000'),
        status: RecordStatus.ACTIVE,
        version: 1n,
        createdAt,
        updatedAt,
        deletedAt: null,
        ...overrides,
      };
    }

    it('caches getById with Date revival, isolates tenants, and invalidates on update/setStatus', async () => {
      const cache = createCache();
      const tx = {
        product: {
          update: vi.fn().mockResolvedValue(
            productRow({ name: 'Gạo ST25 Mới', version: 2n }),
          ),
        },
      };
      const prisma = {
        product: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(productRow())
            .mockResolvedValueOnce(productRow({ tenantId: TENANT_B, name: 'SKU Tenant B' }))
            .mockResolvedValueOnce(productRow())
            .mockResolvedValueOnce(productRow({ name: 'Gạo ST25 Mới', version: 2n }))
            .mockResolvedValueOnce(productRow({ name: 'Gạo ST25 Mới', version: 2n }))
            .mockResolvedValueOnce(
              productRow({
                name: 'Gạo ST25 Mới',
                status: RecordStatus.INACTIVE,
                version: 3n,
              }),
            ),
          update: vi.fn().mockResolvedValue(
            productRow({
              name: 'Gạo ST25 Mới',
              status: RecordStatus.INACTIVE,
              version: 3n,
            }),
          ),
        },
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      };

      const service = new ProductService(prisma as unknown as PrismaService, cache);

      // 1. Miss then Hit on TENANT_A
      const first = await service.getById(TENANT_A, ID_1);
      const second = await service.getById(TENANT_A, ID_1);
      expect(prisma.product.findFirst).toHaveBeenCalledTimes(1);
      expect(first.name).toBe('Gạo ST25 25kg');
      expect(second.name).toBe('Gạo ST25 25kg');
      expect(second.createdAt).toBeInstanceOf(Date);
      expect(second.updatedAt).toBeInstanceOf(Date);
      expect(second.createdAt.toISOString()).toBe(createdAt.toISOString());

      // 2. Cross-tenant isolation (same ID_1 on TENANT_B must not read TENANT_A cache)
      const tenantBResult = await service.getById(TENANT_B, ID_1);
      expect(prisma.product.findFirst).toHaveBeenCalledTimes(2);
      expect(tenantBResult.name).toBe('SKU Tenant B');

      // 3. Update invalidates cache
      await service.update(TENANT_A, ID_1, { name: 'Gạo ST25 Mới' });
      const afterUpdate = await service.getById(TENANT_A, ID_1);
      expect(afterUpdate.name).toBe('Gạo ST25 Mới');
      expect(afterUpdate.version).toBe(2);

      // 4. setStatus invalidates cache
      await service.setStatus(TENANT_A, ID_1, RecordStatus.INACTIVE);
      const afterDisable = await service.getById(TENANT_A, ID_1);
      expect(afterDisable.status).toBe(RecordStatus.INACTIVE);
      expect(afterDisable.version).toBe(3);
    });

    it('fails open when Redis primary store throws and never caches NotFoundException', async () => {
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
        product: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(productRow()),
        },
      };
      const service = new ProductService(prisma as unknown as PrismaService, cache);

      await expect(service.getById(TENANT_A, ID_1)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      // Next call retries DB (missing record was not cached) and succeeds despite broken Redis
      const recovered = await service.getById(TENANT_A, ID_1);
      expect(recovered.sku).toBe('SKU-001');
      expect(prisma.product.findFirst).toHaveBeenCalledTimes(2);
    });
  });

  describe('WarehouseService & VehicleService caching & invalidation', () => {
    it('caches WarehouseService.getById and invalidates on update', async () => {
      const cache = createCache();
      const row = {
        id: ID_1,
        tenantId: TENANT_A,
        code: 'WH-HCM-01',
        name: 'Kho Quận 7',
        addressLine: '100 Nguyễn Văn Linh',
        ward: null,
        district: 'Quận 7',
        province: 'TP.HCM',
        postalCode: null,
        latitude: new Prisma.Decimal('10.732000'),
        longitude: new Prisma.Decimal('106.721000'),
        status: RecordStatus.ACTIVE,
        version: 1n,
        createdAt,
        updatedAt,
        deletedAt: null,
      };
      const tx = {
        warehouse: {
          update: vi.fn().mockResolvedValue({ ...row, name: 'Kho Thủ Đức', version: 2n }),
        },
      };
      const prisma = {
        warehouse: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(row)
            .mockResolvedValueOnce(row)
            .mockResolvedValueOnce({ ...row, name: 'Kho Thủ Đức', version: 2n }),
        },
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      };
      const service = new WarehouseService(prisma as unknown as PrismaService, cache);

      expect((await service.getById(TENANT_A, ID_1)).name).toBe('Kho Quận 7');
      expect((await service.getById(TENANT_A, ID_1)).name).toBe('Kho Quận 7');
      expect(prisma.warehouse.findFirst).toHaveBeenCalledTimes(1);

      await service.update(TENANT_A, ID_1, { name: 'Kho Thủ Đức' });
      expect((await service.getById(TENANT_A, ID_1)).name).toBe('Kho Thủ Đức');
      expect(prisma.warehouse.findFirst).toHaveBeenCalledTimes(3);
    });

    it('caches VehicleService.getById and invalidates on setStatus', async () => {
      const cache = createCache();
      const row = {
        id: ID_1,
        tenantId: TENANT_A,
        code: 'VEH-01',
        licensePlate: '51C-12345',
        capacityWeight: new Prisma.Decimal('1500.000'),
        capacityVolume: new Prisma.Decimal('12.500000'),
        status: RecordStatus.ACTIVE,
        version: 1n,
        createdAt,
        updatedAt,
        deletedAt: null,
      };
      const prisma = {
        vehicle: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(row)
            .mockResolvedValueOnce(row)
            .mockResolvedValueOnce({ ...row, status: RecordStatus.INACTIVE, version: 2n }),
          update: vi
            .fn()
            .mockResolvedValue({ ...row, status: RecordStatus.INACTIVE, version: 2n }),
        },
      };
      const service = new VehicleService(prisma as unknown as PrismaService, cache);

      await service.getById(TENANT_A, ID_1);
      await service.getById(TENANT_A, ID_1);
      expect(prisma.vehicle.findFirst).toHaveBeenCalledTimes(1);

      await service.setStatus(TENANT_A, ID_1, RecordStatus.INACTIVE);
      const updated = await service.getById(TENANT_A, ID_1);
      expect(updated.status).toBe(RecordStatus.INACTIVE);
      expect(updated.createdAt).toBeInstanceOf(Date);
    });
  });

  describe('CustomerService & CustomerAddressService caching & invalidation', () => {
    it('revives CustomerView disabledAt Date and invalidates customer + addresses on disable', async () => {
      const cache = createCache();
      const disabledAt = new Date('2026-10-03T10:00:00.000Z');
      const activeCustomer = {
        id: CUSTOMER_A,
        tenantId: TENANT_A,
        code: 'KH-01',
        name: 'Công ty ABC',
        taxCode: null,
        phone: '0901234567',
        email: null,
        status: RecordStatus.ACTIVE,
        disabledAt: null,
        disabledReason: null,
        version: 1n,
        createdAt,
        updatedAt,
        deletedAt: null,
      };
      const disabledCustomer = {
        ...activeCustomer,
        status: RecordStatus.INACTIVE,
        disabledAt,
        disabledReason: 'Ngừng hợp tác',
        version: 2n,
      };
      const prisma = {
        customer: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(activeCustomer)
            .mockResolvedValueOnce(activeCustomer)
            .mockResolvedValueOnce(disabledCustomer),
          update: vi.fn().mockResolvedValue(disabledCustomer),
        },
      };
      const service = new CustomerService(prisma as unknown as PrismaService, cache);

      await cache.set(TENANT_A, `cust:${CUSTOMER_A}:addrs`, [{ id: ID_1 }], 300);

      await service.getById(TENANT_A, CUSTOMER_A);
      await service.getById(TENANT_A, CUSTOMER_A);
      expect(prisma.customer.findFirst).toHaveBeenCalledTimes(1);

      await service.disable(TENANT_A, CUSTOMER_A, 'Ngừng hợp tác');
      // Address list cache was also invalidated
      expect(await cache.get(TENANT_A, `cust:${CUSTOMER_A}:addrs`)).toBeNull();

      // Fetch twice to verify disabledAt revival on cache HIT
      await service.getById(TENANT_A, CUSTOMER_A);
      const cachedDisabled = await service.getById(TENANT_A, CUSTOMER_A);
      expect(cachedDisabled.status).toBe(RecordStatus.INACTIVE);
      expect(cachedDisabled.disabledAt).toBeInstanceOf(Date);
      expect(cachedDisabled.disabledAt?.toISOString()).toBe(disabledAt.toISOString());
    });

    it('isolates address getById by customerId and invalidates previous default on setDefault', async () => {
      const cache = createCache();
      const addr1 = {
        id: ID_1,
        tenantId: TENANT_A,
        customerId: CUSTOMER_A,
        addressType: 'SHIPPING',
        label: 'Kho 1',
        recipientName: 'Anh A',
        phone: null,
        addressLine: '1 Lê Lợi',
        ward: null,
        district: null,
        province: 'TP.HCM',
        postalCode: null,
        latitude: null,
        longitude: null,
        deliveryNote: null,
        isDefault: true,
        status: RecordStatus.ACTIVE,
        version: 1n,
        createdAt,
        updatedAt,
        deletedAt: null,
      };
      const addr2 = { ...addr1, id: ID_2, label: 'Kho 2', isDefault: false };

      const prisma = {
        customer: { findFirst: vi.fn().mockResolvedValue({ id: CUSTOMER_A }) },
        customerAddress: {
          findMany: vi
            .fn()
            // 1st list() call
            .mockResolvedValueOnce([addr1, addr2])
            // clearDefault() inside setDefault()
            .mockResolvedValueOnce([{ id: ID_1 }])
            // list() after setDefault()
            .mockResolvedValueOnce([
              { ...addr1, isDefault: false },
              { ...addr2, isDefault: true, version: 2n },
            ]),
          findFirst: vi
            .fn()
            // getById(CUSTOMER_A, ID_1)
            .mockResolvedValueOnce(addr1)
            // getById(CUSTOMER_B, ID_1) -> cross-customer miss -> NotFound
            .mockResolvedValueOnce(null)
            // requireAddress inside setDefault(CUSTOMER_A, ID_2)
            .mockResolvedValueOnce(addr2)
            // getById(CUSTOMER_A, ID_1) after invalidation
            .mockResolvedValueOnce({ ...addr1, isDefault: false }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          update: vi.fn().mockResolvedValue({ ...addr2, isDefault: true, version: 2n }),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      };

      const service = new CustomerAddressService(
        prisma as unknown as PrismaService,
        cache,
      );

      // Warm list and single address cache for CUSTOMER_A
      const list1 = await service.list(TENANT_A, CUSTOMER_A);
      const list2 = await service.list(TENANT_A, CUSTOMER_A);
      expect(list1).toHaveLength(2);
      expect(list2[0].createdAt).toBeInstanceOf(Date);
      expect(prisma.customerAddress.findMany).toHaveBeenCalledTimes(1);

      const single1 = await service.getById(TENANT_A, CUSTOMER_A, ID_1);
      expect(single1.isDefault).toBe(true);

      // Cross-customer lookup for ID_1 MUST NOT hit CUSTOMER_A's cache
      await expect(
        service.getById(TENANT_A, CUSTOMER_B, ID_1),
      ).rejects.toBeInstanceOf(NotFoundException);

      // Promoting ID_2 must invalidate list, ID_2, AND previous default ID_1
      await service.setDefault(TENANT_A, CUSTOMER_A, ID_2);

      const refreshedAddr1 = await service.getById(TENANT_A, CUSTOMER_A, ID_1);
      expect(refreshedAddr1.isDefault).toBe(false);

      const refreshedList = await service.list(TENANT_A, CUSTOMER_A);
      expect(refreshedList.find((a) => a.id === ID_2)?.isDefault).toBe(true);
    });
  });

  describe('DriverService & DriverLinkService caching & invalidation', () => {
    it('caches DriverService.getById and invalidates on DriverLinkService.relink', async () => {
      const cache = createCache();
      const driverRow = {
        id: ID_1,
        tenantId: TENANT_A,
        userId: USER_A,
        code: 'DRV-01',
        licenseNumber: 'B2-001',
        licenseExpiry: new Date('2028-01-01T00:00:00.000Z'),
        phone: '0909000111',
        status: RecordStatus.ACTIVE,
        version: 1n,
        linkLockedAt: null,
        deletedAt: null,
        createdAt,
        updatedAt,
      };
      const relinkedRow = { ...driverRow, userId: USER_B, version: 2n };

      const identity = {
        resolve: vi.fn(async (_tid: string, ids: string[]) =>
          ids.map((uid) => ({
            id: uid,
            displayName: uid === USER_A ? 'Tài xế A' : 'Tài xế B',
            email: `${uid}@logix.test`,
            status: 'ACTIVE',
          })),
        ),
        eligible: vi.fn(async (_tid: string, uid: string) => ({
          id: uid,
          displayName: 'Tài xế B',
          email: `${uid}@logix.test`,
          status: 'ACTIVE',
        })),
      };
      const transport = { used: vi.fn().mockResolvedValue(false) };

      const driverFindFirst = vi
        .fn()
        // 1st DriverService.getById -> MISS
        .mockResolvedValueOnce(driverRow)
        // DriverLinkService.prepare -> find driver
        .mockResolvedValueOnce(driverRow)
        // DriverLinkService.prepare -> duplicate userId check
        .mockResolvedValueOnce(null)
        // DriverService.getById after relink -> MISS (re-fetched)
        .mockResolvedValueOnce(relinkedRow);

      const tx = {
        driver: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findFirst: vi.fn().mockResolvedValue(relinkedRow),
        },
        outboxEvent: { create: vi.fn().mockResolvedValue({}) },
      };

      const prisma = {
        driver: { findFirst: driverFindFirst },
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
          fn(tx),
        ),
      };

      const driverService = new DriverService(
        prisma as unknown as PrismaService,
        identity as unknown as IdentityDriverClient,
        cache,
      );
      const linkService = new DriverLinkService(
        prisma as unknown as PrismaService,
        identity as unknown as IdentityDriverClient,
        transport as unknown as TransportDriverClient,
        cache,
      );

      // Cache warm + HIT
      const first = await driverService.getById(TENANT_A, ID_1);
      const second = await driverService.getById(TENANT_A, ID_1);
      expect(first.displayName).toBe('Tài xế A');
      expect(second.displayName).toBe('Tài xế A');
      expect(second.createdAt).toBeInstanceOf(Date);
      expect(driverFindFirst).toHaveBeenCalledTimes(1);

      // Relink invalidates drv:{ID_1}
      await linkService.relink(TENANT_A, ID_1, USER_A, {
        version: 1,
        expectedUserId: USER_A,
        userId: USER_B,
        reason: 'Chuyển tài khoản tài xế',
      });

      const afterRelink = await driverService.getById(TENANT_A, ID_1);
      expect(afterRelink.userId).toBe(USER_B);
      expect(afterRelink.displayName).toBe('Tài xế B');
      expect(afterRelink.version).toBe(2);
    });
  });
});
