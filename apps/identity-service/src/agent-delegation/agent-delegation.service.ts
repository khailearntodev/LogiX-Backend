import { ForbiddenException, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { JwtPayload } from '@logix/auth';
import { SUPER_ADMIN_CONTEXT_ROLE } from '../auth/auth.constants.js';
import { PrismaService } from '../database/prisma.service.js';
import { RolesService } from '../iam/services/roles.service.js';

const DELEGATED_TOKEN_TTL_SECONDS = 120;

export interface DelegatedTokenResult {
  accessToken: string;
  expiresInSeconds: number;
  userId: string;
  tenantId: string;
  role: string | null;
  isSuperAdmin: boolean;
  permissions: string[];
}

@Injectable()
export class AgentDelegationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rolesService: RolesService,
    private readonly jwtService: JwtService,
  ) {}

  async issueShortLivedToken(
    tenantId: string,
    userId: string,
  ): Promise<DelegatedTokenResult> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
      include: {
        userTenants: {
          where: {
            tenantId,
            status: 'ACTIVE',
            deletedAt: null,
            tenant: {
              status: 'ACTIVE',
              deletedAt: null,
            },
          },
          include: { tenant: true },
        },
      },
    });

    if (!user) {
      throw new ForbiddenException('Người dùng không còn quyền truy cập tổ chức này');
    }

    const userTenant = user.userTenants[0];
    const tenant =
      userTenant?.tenant ??
      (user.isSuperAdmin === true
        ? await this.prisma.tenant.findFirst({
            where: { id: tenantId, status: 'ACTIVE', deletedAt: null },
          })
        : null);

    if (!tenant) {
      throw new ForbiddenException('Người dùng không còn quyền truy cập tổ chức này');
    }

    const { permissions } = await this.rolesService.getEffectivePermissions(
      user.id,
      tenantId,
    );
    const role =
      userTenant?.role ??
      (user.isSuperAdmin === true ? SUPER_ADMIN_CONTEXT_ROLE : undefined);

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      tenantId,
      role,
      isSuperAdmin: Boolean(user.isSuperAdmin),
      permissions,
    };

    const accessToken = this.jwtService.sign(payload as Record<string, any>, {
      expiresIn: `${DELEGATED_TOKEN_TTL_SECONDS}s` as any,
    });

    return {
      accessToken,
      expiresInSeconds: DELEGATED_TOKEN_TTL_SECONDS,
      userId: user.id,
      tenantId,
      role: role ?? null,
      isSuperAdmin: Boolean(user.isSuperAdmin),
      permissions,
    };
  }
}
