import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import {
  ADMIN_ACTIVE_MEMBERSHIP_STATUS,
  AdminOrganizationStatus,
} from '../admin.constants.js';
import type { UpdateAdminUserStatusDto } from '../dto/update-admin-user-status.dto.js';

@Injectable()
export class AdminUsersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async updateUserStatus(
    targetUserId: string,
    dto: UpdateAdminUserStatusDto,
    actorUserId: string,
  ) {
    if (targetUserId === actorUserId) {
      throw new BadRequestException(
        'Bạn không thể tự thay đổi trạng thái tài khoản của chính mình',
      );
    }

    const existing = await this.prisma.user.findFirst({
      where: { id: targetUserId, deletedAt: null },
      select: {
        id: true,
        status: true,
        isSuperAdmin: true,
      },
    });

    if (!existing) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }

    if (existing.isSuperAdmin) {
      throw new ForbiddenException(
        'Không thể thay đổi trạng thái tài khoản Quản trị viên nền tảng',
      );
    }

    const isLocking = dto.status === 'LOCKED';

    const updated = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: targetUserId },
        data: {
          status: dto.status,
          version: { increment: 1 },
          ...(isLocking ? { tokenVersion: { increment: 1 } } : {}),
        },
        select: {
          id: true,
          email: true,
          displayName: true,
          phoneNumber: true,
          avatarUrl: true,
          status: true,
          isSuperAdmin: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
          _count: {
            select: {
              userTenants: {
                where: {
                  status: ADMIN_ACTIVE_MEMBERSHIP_STATUS,
                  deletedAt: null,
                  tenant: {
                    status: AdminOrganizationStatus.ACTIVE,
                    deletedAt: null,
                  },
                },
              },
            },
          },
        },
      });

      if (isLocking) {
        await tx.session.updateMany({
          where: { userId: targetUserId, revokedAt: null },
          data: {
            revokedAt: new Date(),
            revokeReason: 'ADMIN_LOCKED',
          },
        });
      }

      return user;
    });

    const { _count, ...userData } = updated;
    return {
      ...userData,
      tenantCount: _count.userTenants,
    };
  }
}
