import { ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../database/prisma.service.js';
import { RolesService } from '../iam/services/roles.service.js';
import { AgentDelegationService } from './agent-delegation.service.js';

describe('AgentDelegationService', () => {
  const userFindFirst = vi.fn();
  const tenantFindFirst = vi.fn();
  const getEffectivePermissions = vi.fn();
  const sign = vi.fn();
  let service: AgentDelegationService;

  beforeEach(async () => {
    vi.clearAllMocks();
    sign.mockReturnValue('signed-short-jwt');
    getEffectivePermissions.mockResolvedValue({
      permissions: ['order:sales-order:read', 'inventory:stock:read'],
    });

    const module = await Test.createTestingModule({
      providers: [
        AgentDelegationService,
        {
          provide: PrismaService,
          useValue: {
            user: { findFirst: userFindFirst },
            tenant: { findFirst: tenantFindFirst },
          },
        },
        {
          provide: RolesService,
          useValue: { getEffectivePermissions },
        },
        {
          provide: JwtService,
          useValue: { sign },
        },
      ],
    }).compile();

    service = module.get(AgentDelegationService);
  });

  it('issues a 120s delegated JWT with fresh permissions for active user & tenant', async () => {
    userFindFirst.mockResolvedValue({
      id: 'user-1',
      email: 'ops@logix.vn',
      isSuperAdmin: false,
      userTenants: [
        {
          role: 'ADMIN',
          tenant: { id: 'tenant-1', status: 'ACTIVE' },
        },
      ],
    });

    const result = await service.issueShortLivedToken('tenant-1', 'user-1');

    expect(result).toEqual({
      accessToken: 'signed-short-jwt',
      expiresInSeconds: 120,
      userId: 'user-1',
      tenantId: 'tenant-1',
      role: 'ADMIN',
      isSuperAdmin: false,
      permissions: ['order:sales-order:read', 'inventory:stock:read'],
    });
    expect(sign).toHaveBeenCalledWith(
      {
        sub: 'user-1',
        email: 'ops@logix.vn',
        tenantId: 'tenant-1',
        role: 'ADMIN',
        isSuperAdmin: false,
        permissions: ['order:sales-order:read', 'inventory:stock:read'],
      },
      { expiresIn: '120s' },
    );
  });

  it('throws ForbiddenException when user is missing or inactive', async () => {
    userFindFirst.mockResolvedValue(null);

    await expect(
      service.issueShortLivedToken('tenant-1', 'user-1'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws ForbiddenException when membership or tenant is inactive', async () => {
    userFindFirst.mockResolvedValue({
      id: 'user-1',
      email: 'ops@logix.vn',
      isSuperAdmin: false,
      userTenants: [],
    });

    await expect(
      service.issueShortLivedToken('tenant-1', 'user-1'),
    ).rejects.toThrow(ForbiddenException);
    expect(tenantFindFirst).not.toHaveBeenCalled();
  });
});
