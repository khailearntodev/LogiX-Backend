import {
  Injectable,
  Optional,
  UnauthorizedException,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import crypto from 'crypto';
import { IAM_PERMISSIONS } from '@logix/auth';
import { LogixCacheService } from '@logix/cache';
import {
  IDENTITY_AI_INSTRUCTIONS_CACHE_TTL_SECONDS,
  identityCacheKeys,
  invalidateUsersPermissions,
} from '../../common/identity-cache.js';
import { PrismaService } from '../../database/prisma.service.js';
import { CreateOrganizationDto } from '../dto/create-organization.dto.js';
import { UpdateOrganizationDto } from '../dto/update-organization.dto.js';
import { UpdateMemberRoleDto } from '../dto/update-member-role.dto.js';
import { UpdateTenantAiInstructionsDto } from '../dto/update-tenant-ai-instructions.dto.js';
import {
  MAX_TENANT_AI_INSTRUCTIONS_LENGTH,
  validateAndNormalizeTenantAiInstructions,
} from '../domain/tenant-ai-instructions.policy.js';
import { RolesService } from '../../iam/services/roles.service.js';
import { SUPER_ADMIN_CONTEXT_ROLE } from '../../auth/auth.constants.js';

export interface TenantAiInstructionsUpdaterView {
  id: string;
  displayName: string;
  email: string;
}

export interface TenantAiInstructionsView {
  tenantId: string;
  customInstructions: string | null;
  enabled: boolean;
  isDefault: boolean;
  maxLength: number;
  version: number;
  updatedAt: Date | null;
  updatedBy: TenantAiInstructionsUpdaterView | null;
}

interface TenantAiInstructionsRecord {
  id: string;
  aiCustomInstructions?: string | null;
  aiInstructionsEnabled?: boolean | null;
  aiInstructionsUpdatedAt?: Date | null;
  aiInstructionsUpdatedBy?: string | null;
  aiInstructionsUpdatedByUser?: TenantAiInstructionsUpdaterView | null;
  version?: bigint | number | null;
}

function toAiInstructionsView(tenant: TenantAiInstructionsRecord): TenantAiInstructionsView {
  const customInstructions = tenant.aiCustomInstructions ?? null;
  const enabled = tenant.aiInstructionsEnabled ?? true;
  const rawVersion = tenant.version;
  const version =
    typeof rawVersion === 'bigint'
      ? Number(rawVersion)
      : typeof rawVersion === 'number'
        ? rawVersion
        : 1;

  return {
    tenantId: tenant.id,
    customInstructions,
    enabled,
    isDefault: customInstructions === null,
    maxLength: MAX_TENANT_AI_INSTRUCTIONS_LENGTH,
    version,
    updatedAt: tenant.aiInstructionsUpdatedAt ?? null,
    updatedBy: tenant.aiInstructionsUpdatedByUser
      ? {
          id: tenant.aiInstructionsUpdatedByUser.id,
          displayName: tenant.aiInstructionsUpdatedByUser.displayName,
          email: tenant.aiInstructionsUpdatedByUser.email,
        }
      : null,
  };
}

function reviveAiInstructionsView(
  view: TenantAiInstructionsView,
): TenantAiInstructionsView {
  return {
    ...view,
    updatedAt:
      view.updatedAt === null
        ? null
        : view.updatedAt instanceof Date
          ? view.updatedAt
          : new Date(view.updatedAt),
  };
}

const LEGAL_PROFILE_FIELDS = [
  'legalName',
  'taxCode',
  'phone',
  'addressLine',
  'ward',
  'district',
  'province',
  'postalCode',
] as const;

type LegalProfileField = (typeof LEGAL_PROFILE_FIELDS)[number];
type LegalProfile = Record<LegalProfileField, string | null>;

/** Only fields present in the request are returned; blank strings clear the value. */
function pickLegalProfileChanges(dto: UpdateOrganizationDto): Partial<LegalProfile> {
  const changes: Partial<LegalProfile> = {};
  for (const field of LEGAL_PROFILE_FIELDS) {
    const value = dto[field];
    if (value !== undefined) {
      const trimmed = value?.trim();
      changes[field] = trimmed ? trimmed : null;
    }
  }
  return changes;
}

function toLegalProfileView(tenant: LegalProfile): LegalProfile {
  return {
    legalName: tenant.legalName,
    taxCode: tenant.taxCode,
    phone: tenant.phone,
    addressLine: tenant.addressLine,
    ward: tenant.ward,
    district: tenant.district,
    province: tenant.province,
    postalCode: tenant.postalCode,
  };
}

@Injectable()
export class OrganizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rolesService: RolesService,
    @Optional() private readonly cache?: LogixCacheService,
  ) { }

  async getTenants(userId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
      include: {
        userTenants: {
          where: {
            status: 'ACTIVE',
            deletedAt: null,
            tenant: {
              status: 'ACTIVE',
              deletedAt: null,
            },
          },
          include: { tenant: true },
          orderBy: { updatedAt: 'desc' },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('Người dùng không hợp lệ hoặc đã bị khóa');
    }

    return user.userTenants.map((ut) => ({
      id: ut.tenant.id,
      code: ut.tenant.code,
      name: ut.tenant.name,
      logoUrl: ut.tenant.logoUrl,
      role: ut.role,
      isDefault: ut.isDefault,
    }));
  }

  async createOrganization(userId: string, dto: CreateOrganizationDto) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
    });

    if (!user) {
      throw new UnauthorizedException('Người dùng không hợp lệ hoặc đã bị khóa');
    }

    const tenantCode = dto.code?.trim() || `tenant-${crypto.randomBytes(6).toString('hex')}`;
    const tenantName = dto.name.trim();

    // Nếu chọn làm mặc định, hủy default của các tenant khác
    if (dto.setAsDefault) {
      await this.prisma.userTenant.updateMany({
        where: { userId },
        data: { isDefault: false },
      });
    }

    const newTenant = await this.prisma.tenant.create({
      data: {
        code: tenantCode,
        name: tenantName,
        status: 'ACTIVE',
        settings: {},
      },
    });

    const userTenant = await this.prisma.userTenant.create({
      data: {
        userId,
        tenantId: newTenant.id,
        role: 'OWNER',
        isDefault: Boolean(dto.setAsDefault),
        status: 'ACTIVE',
      },
    });

    // Tự động khởi tạo 3 vai trò hệ thống (OWNER, ADMIN, MEMBER) và gán role OWNER
    await this.rolesService.initializeTenantRoles(newTenant.id, userId);

    return {
      id: newTenant.id,
      code: newTenant.code,
      name: newTenant.name,
      role: userTenant.role,
      isDefault: userTenant.isDefault,
      message: 'Khởi tạo tổ chức mới thành công',
    };
  }

  async getOrganization(userId: string, tenantId: string) {
    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const userTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        tenant: {
          include: {
            aiInstructionsUpdatedByUser: {
              select: {
                id: true,
                displayName: true,
                email: true,
              },
            },
          },
        },
      },
    });

    const tenant = platformTenant ?? userTenant?.tenant;
    if (!tenant || tenant.deletedAt !== null || tenant.status !== 'ACTIVE') {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không có quyền truy cập');
    }

    return {
      id: tenant.id,
      code: tenant.code,
      name: tenant.name,
      logoUrl: tenant.logoUrl,
      status: tenant.status,
      settings: tenant.settings,
      legalProfile: toLegalProfileView(tenant),
      aiInstructions: toAiInstructionsView(tenant),
      role: userTenant?.role ?? SUPER_ADMIN_CONTEXT_ROLE,
      isDefault: userTenant?.isDefault ?? false,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
    };
  }

  async updateOrganization(userId: string, tenantId: string, dto: UpdateOrganizationDto) {
    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const userTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        tenant: true,
      },
    });

    const tenant = platformTenant ?? userTenant?.tenant;
    if (!tenant || tenant.deletedAt !== null || tenant.status !== 'ACTIVE') {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không có quyền truy cập');
    }

    const hasAiInstructionChange =
      dto.aiCustomInstructions !== undefined || dto.aiInstructionsEnabled !== undefined;

    if (!platformTenant) {
      await this.assertTenantPermission(
        userId,
        tenantId,
        IAM_PERMISSIONS.ORGANIZATION_MANAGE,
        'Bạn không có quyền cập nhật thông tin tổ chức này',
      );
      if (hasAiInstructionChange) {
        await this.assertTenantPermission(
          userId,
          tenantId,
          IAM_PERMISSIONS.AI_INSTRUCTIONS_MANAGE,
          'Bạn không có quyền cấu hình chỉ dẫn AI của tổ chức này',
        );
      }
    }

    const legalChanges = pickLegalProfileChanges(dto);
    const mergedAddressLine =
      legalChanges.addressLine !== undefined ? legalChanges.addressLine : tenant.addressLine;
    const mergedProvince =
      legalChanges.province !== undefined ? legalChanges.province : tenant.province;
    // Mirrors ck_tenants_legal_address so the caller gets a 400 instead of a DB error.
    if (!mergedAddressLine !== !mergedProvince) {
      throw new BadRequestException(
        'Địa chỉ pháp lý phải có đồng thời địa chỉ chi tiết và tỉnh/thành phố',
      );
    }

    const normalizedAiInstructions =
      dto.aiCustomInstructions !== undefined
        ? validateAndNormalizeTenantAiInstructions(dto.aiCustomInstructions)
        : undefined;

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(dto.logoUrl !== undefined && { logoUrl: dto.logoUrl ? dto.logoUrl.trim() : null }),
        ...legalChanges,
        ...(normalizedAiInstructions !== undefined && {
          aiCustomInstructions: normalizedAiInstructions,
        }),
        ...(dto.aiInstructionsEnabled !== undefined && {
          aiInstructionsEnabled: dto.aiInstructionsEnabled,
        }),
        ...(hasAiInstructionChange && {
          aiInstructionsUpdatedAt: new Date(),
          aiInstructionsUpdatedBy: userId,
          version: { increment: 1 },
        }),
      },
    });

    return {
      id: updatedTenant.id,
      code: updatedTenant.code,
      name: updatedTenant.name,
      logoUrl: updatedTenant.logoUrl,
      legalProfile: toLegalProfileView(updatedTenant),
      aiInstructions: toAiInstructionsView(updatedTenant),
      role: userTenant?.role ?? SUPER_ADMIN_CONTEXT_ROLE,
      isDefault: userTenant?.isDefault ?? false,
      message: 'Cập nhật thông tin tổ chức thành công',
    };
  }

  async getTenantAiInstructions(
    userId: string,
    tenantId: string,
  ): Promise<TenantAiInstructionsView> {
    if (this.cache) {
      const cached = await this.cache.get<TenantAiInstructionsView>(
        tenantId,
        identityCacheKeys.aiInstructions(),
      );
      if (cached !== null) {
        const platformTenant = await this.getPlatformTenant(userId, tenantId);
        const hasMembership = platformTenant
          ? true
          : Boolean(
              await this.prisma.userTenant.findFirst({
                where: {
                  userId,
                  tenantId,
                  status: 'ACTIVE',
                  deletedAt: null,
                  user: {
                    status: 'ACTIVE',
                    deletedAt: null,
                  },
                  tenant: {
                    status: 'ACTIVE',
                    deletedAt: null,
                  },
                },
                select: { id: true },
              }),
            );
        if (!hasMembership) {
          throw new NotFoundException(
            'Không tìm thấy tổ chức hoặc bạn không có quyền truy cập',
          );
        }
        return reviveAiInstructionsView(cached);
      }
    }

    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const userTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        tenant: {
          include: {
            aiInstructionsUpdatedByUser: {
              select: {
                id: true,
                displayName: true,
                email: true,
              },
            },
          },
        },
      },
    });

    const tenant = platformTenant ?? userTenant?.tenant;
    if (!tenant || tenant.deletedAt !== null || tenant.status !== 'ACTIVE') {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không có quyền truy cập');
    }

    const view = toAiInstructionsView(tenant);
    await this.cache?.set(
      tenantId,
      identityCacheKeys.aiInstructions(),
      view,
      IDENTITY_AI_INSTRUCTIONS_CACHE_TTL_SECONDS,
    );
    return view;
  }

  async updateTenantAiInstructions(
    userId: string,
    tenantId: string,
    dto: UpdateTenantAiInstructionsDto,
  ): Promise<TenantAiInstructionsView & { message: string }> {
    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const userTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        tenant: true,
      },
    });

    const tenant = platformTenant ?? userTenant?.tenant;
    if (!tenant || tenant.deletedAt !== null || tenant.status !== 'ACTIVE') {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không có quyền truy cập');
    }

    if (!platformTenant) {
      await this.assertTenantPermission(
        userId,
        tenantId,
        IAM_PERMISSIONS.AI_INSTRUCTIONS_MANAGE,
        'Bạn không có quyền cấu hình chỉ dẫn AI của tổ chức này',
      );
    }

    const normalizedInstructions =
      dto.customInstructions !== undefined
        ? validateAndNormalizeTenantAiInstructions(dto.customInstructions)
        : tenant.aiCustomInstructions;
    const nextEnabled =
      dto.enabled !== undefined ? dto.enabled : (tenant.aiInstructionsEnabled ?? true);

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        aiCustomInstructions: normalizedInstructions,
        aiInstructionsEnabled: nextEnabled,
        aiInstructionsUpdatedAt: new Date(),
        aiInstructionsUpdatedBy: userId,
        version: { increment: 1 },
      },
      include: {
        aiInstructionsUpdatedByUser: {
          select: {
            id: true,
            displayName: true,
            email: true,
          },
        },
      },
    });

    await this.cache?.del(tenantId, identityCacheKeys.aiInstructions());

    return {
      ...toAiInstructionsView(updatedTenant),
      message: 'Cập nhật cấu hình chỉ dẫn AI của tổ chức thành công',
    };
  }

  async resetTenantAiInstructions(
    userId: string,
    tenantId: string,
  ): Promise<TenantAiInstructionsView & { message: string }> {
    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const userTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        tenant: true,
      },
    });

    const tenant = platformTenant ?? userTenant?.tenant;
    if (!tenant || tenant.deletedAt !== null || tenant.status !== 'ACTIVE') {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không có quyền truy cập');
    }

    if (!platformTenant) {
      await this.assertTenantPermission(
        userId,
        tenantId,
        IAM_PERMISSIONS.AI_INSTRUCTIONS_MANAGE,
        'Bạn không có quyền khôi phục chỉ dẫn AI mặc định của tổ chức này',
      );
    }

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        aiCustomInstructions: null,
        aiInstructionsEnabled: true,
        aiInstructionsUpdatedAt: new Date(),
        aiInstructionsUpdatedBy: userId,
        version: { increment: 1 },
      },
      include: {
        aiInstructionsUpdatedByUser: {
          select: {
            id: true,
            displayName: true,
            email: true,
          },
        },
      },
    });

    await this.cache?.del(tenantId, identityCacheKeys.aiInstructions());

    return {
      ...toAiInstructionsView(updatedTenant),
      message: 'Đã khôi phục chỉ dẫn AI của tổ chức về mặc định hệ thống',
    };
  }

  async setDefaultTenant(userId: string, tenantId: string) {
    const targetUserTenant = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
    });

    if (!targetUserTenant) {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không thuộc về tổ chức này');
    }

    await this.prisma.$transaction([
      this.prisma.userTenant.updateMany({
        where: { userId },
        data: { isDefault: false },
      }),
      this.prisma.userTenant.update({
        where: { id: targetUserTenant.id },
        data: { isDefault: true },
      }),
    ]);

    return {
      tenantId,
      isDefault: true,
      message: 'Đặt tổ chức mặc định thành công',
    };
  }

  async getMembers(userId: string, tenantId: string) {
    const platformTenant = await this.getPlatformTenant(userId, tenantId);
    const callerMembership = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
    });

    if (!platformTenant) {
      if (!callerMembership) {
        throw new ForbiddenException('Bạn không có quyền xem danh sách thành viên của tổ chức này');
      }
      await this.assertTenantPermission(
        userId,
        tenantId,
        IAM_PERMISSIONS.MEMBER_READ,
        'Bạn không có quyền xem danh sách thành viên của tổ chức này',
      );
    }

    const memberships = await this.prisma.userTenant.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            avatarUrl: true,
            phoneNumber: true,
            status: true,
            createdAt: true,
          },
        },
      },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    });

    return memberships.map((m) => ({
      id: m.id,
      userId: m.user.id,
      email: m.user.email,
      displayName: m.user.displayName,
      avatarUrl: m.user.avatarUrl,
      phoneNumber: m.user.phoneNumber,
      role: m.role,
      isDefault: m.isDefault,
      joinedAt: m.createdAt,
    }));
  }

  async updateMemberRole(
    callerUserId: string,
    tenantId: string,
    memberId: string,
    dto: UpdateMemberRoleDto,
  ) {
    const platformTenant = await this.getPlatformTenant(callerUserId, tenantId);
    const caller = await this.prisma.userTenant.findFirst({
      where: {
        userId: callerUserId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
    });

    if (!platformTenant) {
      if (!caller) {
        throw new ForbiddenException('Bạn không có quyền phân quyền thành viên của tổ chức này');
      }
      await this.assertTenantPermission(
        callerUserId,
        tenantId,
        IAM_PERMISSIONS.MEMBER_ASSIGN_ROLE,
        'Bạn không có quyền phân quyền thành viên của tổ chức này',
      );
    }

    const targetMembership = await this.prisma.userTenant.findFirst({
      where: {
        id: memberId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: { user: true },
    });

    if (!targetMembership) {
      throw new NotFoundException('Không tìm thấy thành viên trong tổ chức');
    }

    // Không cho phép tự thay đổi vai trò của chính mình
    if (targetMembership.userId === callerUserId) {
      throw new BadRequestException('Bạn không được phép tự thay đổi vai trò của chính mình');
    }

    // Chỉ SUPER_ADMIN mới được thay đổi vai trò của Chủ sở hữu, và tổ chức phải luôn còn ít nhất 1 OWNER
    if (targetMembership.role === 'OWNER') {
      if (!platformTenant) {
        throw new ForbiddenException('Không thể thay đổi vai trò của Chủ sở hữu (OWNER)');
      }
      if (dto.role !== 'OWNER') {
        const ownerCount = await this.prisma.userTenant.count({
          where: {
            tenantId,
            role: 'OWNER',
            status: 'ACTIVE',
            deletedAt: null,
          },
        });
        if (ownerCount <= 1) {
          throw new BadRequestException(
            'Tổ chức cần có ít nhất một Chủ sở hữu. Hãy bổ nhiệm Chủ sở hữu khác trước khi hạ vai trò.',
          );
        }
      }
    }

    // Chỉ OWNER hoặc SUPER_ADMIN mới được quyền bổ nhiệm OWNER khác
    if (!platformTenant && caller?.role !== 'OWNER' && dto.role === 'OWNER') {
      throw new ForbiddenException('Chỉ Chủ sở hữu mới có quyền bổ nhiệm Chủ sở hữu khác');
    }

    const updated = await this.prisma.userTenant.update({
      where: { id: memberId },
      data: { role: dto.role },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            avatarUrl: true,
          },
        },
      },
    });

    await invalidateUsersPermissions(this.cache, tenantId, [updated.userId]);

    return {
      id: updated.id,
      userId: updated.userId,
      role: updated.role,
      displayName: updated.user.displayName,
      message: `Đã cập nhật vai trò của ${updated.user.displayName} thành ${dto.role}`,
    };
  }

  async removeMember(callerUserId: string, tenantId: string, memberId: string) {
    const platformTenant = await this.getPlatformTenant(callerUserId, tenantId);
    const caller = await this.prisma.userTenant.findFirst({
      where: {
        userId: callerUserId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
    });

    if (!platformTenant) {
      if (!caller) {
        throw new ForbiddenException('Bạn không có quyền khai trừ thành viên của tổ chức này');
      }
      await this.assertTenantPermission(
        callerUserId,
        tenantId,
        IAM_PERMISSIONS.MEMBER_REMOVE,
        'Bạn không có quyền khai trừ thành viên của tổ chức này',
      );
    }

    const targetMembership = await this.prisma.userTenant.findFirst({
      where: {
        id: memberId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: { user: true },
    });

    if (!targetMembership) {
      throw new NotFoundException('Không tìm thấy thành viên trong tổ chức');
    }

    // Không thể tự khai trừ chính mình
    if (targetMembership.userId === callerUserId) {
      throw new BadRequestException('Bạn không thể tự khai trừ chính mình khỏi tổ chức');
    }

    // Chỉ SUPER_ADMIN mới được khai trừ Chủ sở hữu, và tổ chức phải luôn còn ít nhất 1 OWNER
    if (targetMembership.role === 'OWNER') {
      if (!platformTenant) {
        throw new ForbiddenException('Không thể khai trừ Chủ sở hữu (OWNER) khỏi tổ chức');
      }
      const ownerCount = await this.prisma.userTenant.count({
        where: {
          tenantId,
          role: 'OWNER',
          status: 'ACTIVE',
          deletedAt: null,
        },
      });
      if (ownerCount <= 1) {
        throw new BadRequestException(
          'Tổ chức cần có ít nhất một Chủ sở hữu. Hãy bổ nhiệm Chủ sở hữu khác trước khi khai trừ.',
        );
      }
    }

    // Thực hiện soft-delete thành viên khỏi tổ chức
    await this.prisma.userTenant.update({
      where: { id: memberId },
      data: {
        status: 'INACTIVE',
        deletedAt: new Date(),
      },
    });

    await invalidateUsersPermissions(this.cache, tenantId, [targetMembership.userId]);

    return {
      id: memberId,
      message: `Đã khai trừ ${targetMembership.user.displayName} khỏi tổ chức thành công`,
    };
  }

  /**
   * Self-service leave. Business rules (in check order):
   * 1. Caller must hold an ACTIVE membership in an ACTIVE tenant.
   * 2. OWNER cannot leave — ownership must be transferred or the tenant deleted.
   * 3. Caller must belong to at least one other ACTIVE tenant (create/join one first).
   * 4. The default tenant cannot be left — set another tenant as default first.
   * Side effects run in one transaction: soft-delete membership + role grants
   * (restorable by a later invitation) and revoke sessions bound to the tenant.
   */
  async leaveOrganization(userId: string, tenantId: string) {
    const membership = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
        user: {
          status: 'ACTIVE',
          deletedAt: null,
        },
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
      include: { tenant: { select: { name: true } } },
    });

    if (!membership) {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc bạn không thuộc về tổ chức này');
    }

    if (membership.role === 'OWNER') {
      throw new ForbiddenException(
        'Chủ sở hữu (OWNER) không thể rời tổ chức. Hãy chuyển quyền sở hữu hoặc xóa tổ chức.',
      );
    }

    const otherActiveTenants = await this.prisma.userTenant.count({
      where: {
        userId,
        tenantId: { not: tenantId },
        status: 'ACTIVE',
        deletedAt: null,
        tenant: {
          status: 'ACTIVE',
          deletedAt: null,
        },
      },
    });

    if (otherActiveTenants === 0) {
      throw new BadRequestException(
        'Bạn không thể rời tổ chức duy nhất của mình. Hãy tạo hoặc tham gia một tổ chức khác trước.',
      );
    }

    if (membership.isDefault) {
      throw new BadRequestException(
        'Không thể rời tổ chức mặc định. Hãy đặt một tổ chức khác làm mặc định trước.',
      );
    }

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.userTenant.update({
        where: { id: membership.id },
        data: {
          status: 'INACTIVE',
          deletedAt: now,
          isDefault: false,
        },
      }),
      this.prisma.userRole.updateMany({
        where: { tenantId, userId, deletedAt: null },
        data: { deletedAt: now },
      }),
      this.prisma.session.updateMany({
        where: { tenantId, userId, revokedAt: null },
        data: {
          revokedAt: now,
          revokeReason: 'LEFT_TENANT',
        },
      }),
    ]);

    await invalidateUsersPermissions(this.cache, tenantId, [userId]);

    return {
      tenantId,
      message: `Bạn đã rời khỏi tổ chức ${membership.tenant.name} thành công`,
    };
  }

  async deleteOrganization(userId: string, tenantId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
      select: { id: true, isSuperAdmin: true },
    });

    if (!user) {
      throw new NotFoundException('Không tìm thấy tài khoản người dùng');
    }

    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
    });

    if (!tenant) {
      throw new NotFoundException('Không tìm thấy tổ chức hoặc tổ chức đã bị xóa');
    }

    const isSuperAdmin = user.isSuperAdmin === true;

    // Kiểm tra membership của người gọi trong tổ chức (nếu có)
    const callerMembership = await this.prisma.userTenant.findFirst({
      where: {
        userId,
        tenantId,
        status: 'ACTIVE',
        deletedAt: null,
      },
    });

    const isOwner = callerMembership?.role === 'OWNER';

    // Ràng buộc thẩm quyền: Tuyệt đối chỉ SUPER_ADMIN hoặc OWNER mới được quyền xóa tổ chức
    if (!isSuperAdmin && !isOwner) {
      throw new ForbiddenException('Bạn không có quyền thực hiện thao tác này');
    }

    // Nghiệp vụ an toàn: Đối với OWNER, bắt buộc không còn thành viên nào khác trong tổ chức
    if (!isSuperAdmin) {
      const otherMembersCount = await this.prisma.userTenant.count({
        where: {
          tenantId,
          status: 'ACTIVE',
          deletedAt: null,
          userId: { not: userId },
          user: {
            status: 'ACTIVE',
            deletedAt: null,
          },
        },
      });

      if (otherMembersCount > 0) {
        throw new BadRequestException(
          'Không thể xóa tổ chức khi vẫn còn thành viên khác. Hãy khai trừ tất cả các thành viên ra khỏi tổ chức trước khi xóa.',
        );
      }
    }

    const timestamp = Date.now();
    const anonymizedCode = `deleted_${timestamp}_${tenant.code}`;

    const affectedMemberUserIds = this.cache
      ? (
          await this.prisma.userTenant.findMany({
            where: { tenantId, deletedAt: null },
            select: { userId: true },
          })
        ).map((entry) => entry.userId)
      : [];

    // Tìm các tài khoản đang đặt tổ chức này làm mặc định để chuẩn bị chuyển giao
    const usersWithThisAsDefault = await this.prisma.userTenant.findMany({
      where: {
        tenantId,
        isDefault: true,
      },
      select: { userId: true },
    });

    // Thực hiện ngắt kết nối an toàn trong transaction
    await this.prisma.$transaction([
      // 1. Vô hiệu hóa tổ chức và ẩn danh hóa mã định danh để tránh conflict unique key
      this.prisma.tenant.update({
        where: { id: tenantId },
        data: {
          code: anonymizedCode,
          status: 'DISABLED',
          deletedAt: new Date(),
        },
      }),
      // 2. Vô hiệu hóa toàn bộ quyền hạn và liên kết thành viên trong tổ chức
      this.prisma.userTenant.updateMany({
        where: { tenantId, deletedAt: null },
        data: {
          status: 'INACTIVE',
          deletedAt: new Date(),
          isDefault: false,
        },
      }),
      // 3. Thu hồi toàn bộ các lời mời đang chờ gia nhập tổ chức
      this.prisma.tenantInvitation.updateMany({
        where: { tenantId, deletedAt: null },
        data: {
          status: 'REVOKED',
          deletedAt: new Date(),
        },
      }),
      // 4. Thu hồi toàn bộ các phiên đăng nhập (sessions) gắn với tổ chức
      this.prisma.session.updateMany({
        where: { tenantId, revokedAt: null },
        data: {
          revokedAt: new Date(),
          revokeReason: 'TENANT_DELETED',
        },
      }),
    ]);

    if (this.cache) {
      await this.cache.del(tenantId, [
        identityCacheKeys.tenantActive(),
        identityCacheKeys.aiInstructions(),
      ]);
      await invalidateUsersPermissions(this.cache, tenantId, affectedMemberUserIds);
    }

    // Di dời default organization cho các user bị ảnh hưởng sang tổ chức hoạt động khác
    for (const item of usersWithThisAsDefault) {
      const remainingUserTenant = await this.prisma.userTenant.findFirst({
        where: {
          userId: item.userId,
          status: 'ACTIVE',
          deletedAt: null,
          tenantId: { not: tenantId },
          tenant: {
            status: 'ACTIVE',
            deletedAt: null,
          },
        },
        orderBy: { updatedAt: 'desc' },
      });

      if (remainingUserTenant) {
        await this.prisma.userTenant.update({
          where: { id: remainingUserTenant.id },
          data: { isDefault: true },
        });
      }
    }

    return {
      message: 'Xóa tổ chức thành công. Bạn vẫn có thể hoạt động bình thường trong các tổ chức khác.',
    };
  }

  private async assertTenantPermission(
    userId: string,
    tenantId: string,
    requiredPermission: string,
    forbiddenMessage: string,
  ): Promise<void> {
    const effective = await this.rolesService.getEffectivePermissions(userId, tenantId);
    const hasWildcard =
      effective.isSuperAdmin === true ||
      effective.isOwner === true ||
      effective.permissions.includes('*');

    if (hasWildcard || effective.permissions.includes(requiredPermission)) {
      return;
    }

    throw new ForbiddenException(forbiddenMessage);
  }

  private async getPlatformTenant(userId: string, tenantId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
      select: { isSuperAdmin: true },
    });
    if (user?.isSuperAdmin !== true) return null;
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, status: 'ACTIVE', deletedAt: null },
      include: {
        aiInstructionsUpdatedByUser: {
          select: {
            id: true,
            displayName: true,
            email: true,
          },
        },
      },
    });
    if (!tenant) {
      throw new NotFoundException('Không tìm thấy tổ chức đang hoạt động');
    }
    return tenant;
  }
}
