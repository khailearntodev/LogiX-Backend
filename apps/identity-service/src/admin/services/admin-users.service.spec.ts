import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service.js';
import { AdminUsersService } from './admin-users.service.js';

describe('AdminUsersService', () => {
  const user = {
    findFirst: vi.fn(),
    update: vi.fn(),
  };
  const session = {
    updateMany: vi.fn(),
  };
  const prismaMock = {
    user,
    session,
    $transaction: vi.fn(
      (cb: (tx: { user: typeof user; session: typeof session }) => unknown) =>
        cb({ user, session }),
    ),
  };

  let service: AdminUsersService;

  beforeEach(async () => {
    vi.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        AdminUsersService,
        { provide: PrismaService, useValue: prismaMock },
      ],
    }).compile();
    service = module.get(AdminUsersService);
  });

  it('rejects self-lock / self-status change', async () => {
    await expect(
      service.updateUserStatus('sa-1', { status: 'LOCKED' }, 'sa-1'),
    ).rejects.toThrow(BadRequestException);
    expect(user.findFirst).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when target user does not exist', async () => {
    user.findFirst.mockResolvedValue(null);
    await expect(
      service.updateUserStatus('missing-id', { status: 'LOCKED' }, 'sa-1'),
    ).rejects.toThrow(NotFoundException);
  });

  it('forbids locking another SUPER_ADMIN', async () => {
    user.findFirst.mockResolvedValue({
      id: 'sa-2',
      status: 'ACTIVE',
      isSuperAdmin: true,
    });
    await expect(
      service.updateUserStatus('sa-2', { status: 'LOCKED' }, 'sa-1'),
    ).rejects.toThrow(ForbiddenException);
    expect(user.update).not.toHaveBeenCalled();
  });

  it('locks an active user, increments tokenVersion, and revokes active sessions', async () => {
    user.findFirst.mockResolvedValue({
      id: 'u-1',
      status: 'ACTIVE',
      isSuperAdmin: false,
    });
    user.update.mockResolvedValue({
      id: 'u-1',
      email: 'member@logix.vn',
      displayName: 'Member',
      phoneNumber: null,
      avatarUrl: null,
      status: 'LOCKED',
      isSuperAdmin: false,
      lastLoginAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      _count: { userTenants: 1 },
    });

    const result = await service.updateUserStatus(
      'u-1',
      { status: 'LOCKED' },
      'sa-1',
    );

    expect(result.status).toBe('LOCKED');
    expect(result.tenantCount).toBe(1);
    expect(user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'u-1' },
        data: expect.objectContaining({
          status: 'LOCKED',
          tokenVersion: { increment: 1 },
        }),
      }),
    );
    expect(session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'u-1', revokedAt: null },
        data: expect.objectContaining({ revokeReason: 'ADMIN_LOCKED' }),
      }),
    );
  });

  it('unlocks a locked user without revoking sessions', async () => {
    user.findFirst.mockResolvedValue({
      id: 'u-1',
      status: 'LOCKED',
      isSuperAdmin: false,
    });
    user.update.mockResolvedValue({
      id: 'u-1',
      email: 'member@logix.vn',
      displayName: 'Member',
      phoneNumber: null,
      avatarUrl: null,
      status: 'ACTIVE',
      isSuperAdmin: false,
      lastLoginAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      _count: { userTenants: 1 },
    });

    const result = await service.updateUserStatus(
      'u-1',
      { status: 'ACTIVE' },
      'sa-1',
    );

    expect(result.status).toBe('ACTIVE');
    expect(session.updateMany).not.toHaveBeenCalled();
  });
});
