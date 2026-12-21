import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { LogixCacheService } from '@logix/cache';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import {
  DEFAULT_PAGE_SIZE,
  RecordStatus,
} from '../../common/master-data.constants.js';
import {
  allocateNextMasterDataCode,
  syncMasterDataCodeSequence,
} from '../../common/master-data-code.js';
import {
  getOrLoadCached,
  masterDataCacheKeys,
  reviveTimestamps,
} from '../../common/master-data-cache.js';
import { toVehicleView } from '../../common/master-data.mappers.js';
import { isUniqueViolation, toConflict } from '../../common/prisma-error.js';
import type { Paginated, VehicleView } from '../../common/master-data.types.js';
import type { PaginationQueryDto } from '../../common/dto/pagination-query.dto.js';
import type { CreateVehicleDto, UpdateVehicleDto } from '../dto/vehicle.dto.js';

const DUPLICATE = 'Mã phương tiện hoặc biển số đã tồn tại trong tổ chức này';

@Injectable()
export class VehicleService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cache?: LogixCacheService,
  ) {}

  async create(tenantId: string, dto: CreateVehicleDto): Promise<VehicleView> {
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const manualCode = dto.code?.trim();
        const existingCodes = (
          await tx.vehicle.findMany({
            where: { tenantId },
            select: { code: true },
          })
        ).map((vehicle) => vehicle.code);
        await syncMasterDataCodeSequence(
          tx,
          tenantId,
          'vehicle',
          existingCodes,
          manualCode,
        );
        const code =
          manualCode ??
          (await allocateNextMasterDataCode(tx, tenantId, 'vehicle'));

        return tx.vehicle.create({
          data: {
            tenantId,
            code,
            licensePlate: dto.licensePlate,
            capacityWeight: new Prisma.Decimal(dto.capacityWeight),
            capacityVolume: new Prisma.Decimal(dto.capacityVolume),
            status: RecordStatus.ACTIVE,
          },
        });
      });

      return toVehicleView(row);
    } catch (error) {
      toConflict(error, DUPLICATE);
    }
  }

  async list(
    tenantId: string,
    query: PaginationQueryDto,
  ): Promise<Paginated<VehicleView>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;

    const where: Prisma.VehicleWhereInput = {
      tenantId,
      deletedAt: null,
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? {
            OR: [
              { code: { contains: query.q, mode: 'insensitive' } },
              { licensePlate: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.vehicle.findMany({
        where,
        orderBy: [{ code: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.vehicle.count({ where }),
    ]);

    return { items: rows.map(toVehicleView), page, pageSize, total };
  }

  async getById(tenantId: string, id: string): Promise<VehicleView> {
    return getOrLoadCached(
      this.cache,
      tenantId,
      masterDataCacheKeys.vehicle(id),
      async () => toVehicleView(await this.requireVehicle(tenantId, id)),
      reviveTimestamps,
    );
  }

  async update(
    tenantId: string,
    id: string,
    dto: UpdateVehicleDto,
  ): Promise<VehicleView> {
    await this.requireVehicle(tenantId, id);

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const code = dto.code?.trim();
        if (code) {
          await syncMasterDataCodeSequence(tx, tenantId, 'vehicle', [], code);
        }

        return tx.vehicle.update({
          where: { id },
          data: {
            ...(code ? { code } : {}),
            ...(dto.licensePlate === undefined
              ? {}
              : { licensePlate: dto.licensePlate }),
            ...(dto.capacityWeight === undefined
              ? {}
              : { capacityWeight: new Prisma.Decimal(dto.capacityWeight) }),
            ...(dto.capacityVolume === undefined
              ? {}
              : { capacityVolume: new Prisma.Decimal(dto.capacityVolume) }),
            version: { increment: 1 },
          },
        });
      });

      await this.cache?.del(tenantId, masterDataCacheKeys.vehicle(id));
      return toVehicleView(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        toConflict(error, DUPLICATE);
      }
      throw error;
    }
  }

  /** BR-TEN-004: referenced master data is disabled, never hard deleted. */
  async setStatus(
    tenantId: string,
    id: string,
    status: RecordStatus,
  ): Promise<VehicleView> {
    const current = await this.requireVehicle(tenantId, id);

    if (current.status === status) {
      return toVehicleView(current);
    }

    const row = await this.prisma.vehicle.update({
      where: { id },
      data: { status, version: { increment: 1 } },
    });

    await this.cache?.del(tenantId, masterDataCacheKeys.vehicle(id));
    return toVehicleView(row);
  }

  private async requireVehicle(tenantId: string, id: string) {
    const row = await this.prisma.vehicle.findFirst({
      where: { id, tenantId, deletedAt: null },
    });

    if (!row) {
      throw new NotFoundException('Không tìm thấy phương tiện');
    }

    return row;
  }
}
