import type { LogixCacheService } from '@logix/cache';

export const NOTIFICATION_CACHE_PREFIX = 'notif';
export const NOTIFICATION_UNREAD_CACHE_TTL_SECONDS = 180;
export const NOTIFICATION_PERMISSION_USERS_CACHE_TTL_SECONDS = 60;
const INVALIDATION_CHUNK_SIZE = 500;

export const notificationCacheKeys = {
  unreadCount: (userId: string) => `u:${userId}:unread`,
  permissionUsers: (permissionCode: string) => `perm_users:${permissionCode}`,
  orderPendingStockCooldown: (warehouseId: string, productId: string) =>
    `pending_stock:${warehouseId}:${productId}`,
} as const;

/**
 * Invalidates cached unread counts for one or more users within a tenant,
 * chunking large recipient batches so Redis `UNLINK` argument lists stay bounded.
 */
export async function invalidateUsersUnreadCount(
  cache: LogixCacheService | undefined,
  tenantId: string,
  userIds: readonly string[],
): Promise<void> {
  if (!cache || userIds.length === 0) {
    return;
  }

  const uniqueKeys = [...new Set(userIds)].map((userId) =>
    notificationCacheKeys.unreadCount(userId),
  );

  for (let offset = 0; offset < uniqueKeys.length; offset += INVALIDATION_CHUNK_SIZE) {
    await cache.del(
      tenantId,
      uniqueKeys.slice(offset, offset + INVALIDATION_CHUNK_SIZE),
    );
  }
}
