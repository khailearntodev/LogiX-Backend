import type { LogixCacheService } from '@logix/cache';

export const IDENTITY_CACHE_PREFIX = 'id';
export const IDENTITY_PERMS_CACHE_TTL_SECONDS = 120;
export const IDENTITY_TENANT_ACTIVE_CACHE_TTL_SECONDS = 120;
export const IDENTITY_AI_INSTRUCTIONS_CACHE_TTL_SECONDS = 300;
const INVALIDATION_CHUNK_SIZE = 500;

export const identityCacheKeys = {
  userPermissions: (userId: string) => `u:${userId}:perms`,
  tenantActive: () => 'tenant_active',
  aiInstructions: () => 'ai_instructions',
} as const;

export interface CachedEffectivePermissions {
  isSuperAdmin: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  roles: string[];
  permissions: string[];
}

export async function invalidateUsersPermissions(
  cache: LogixCacheService | undefined,
  tenantId: string,
  userIds: readonly string[],
): Promise<void> {
  if (!cache || userIds.length === 0) {
    return;
  }

  const uniqueKeys = [...new Set(userIds)].map((userId) =>
    identityCacheKeys.userPermissions(userId),
  );

  for (let offset = 0; offset < uniqueKeys.length; offset += INVALIDATION_CHUNK_SIZE) {
    await cache.del(
      tenantId,
      uniqueKeys.slice(offset, offset + INVALIDATION_CHUNK_SIZE),
    );
  }
}
