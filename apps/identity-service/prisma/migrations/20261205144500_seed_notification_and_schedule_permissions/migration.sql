-- Seed notification inbox and AI schedule permissions (OWNER-only default policy).
-- ADMIN, MEMBER, and custom roles must be granted explicitly by OWNER or SUPER_ADMIN in the Permission Matrix.
INSERT INTO "identity"."permissions" ("id", "module", "resource", "action", "code", "name", "description", "created_at", "updated_at", "version", "deleted_at")
VALUES
  (
    gen_random_uuid(),
    'NOTIFICATION',
    'inbox',
    'read',
    'notification:inbox:read',
    'Xem hộp thư thông báo',
    'Cho phép xem danh sách thông báo cá nhân, đánh dấu đã đọc và lưu trữ thông báo',
    NOW(),
    NOW(),
    1,
    NULL
  ),
  (
    gen_random_uuid(),
    'AGENT',
    'schedule',
    'read',
    'agent:schedule:read',
    'Xem lịch tự động AI',
    'Cho phép xem danh sách lịch chạy tự động AI và lịch sử thực thi',
    NOW(),
    NOW(),
    1,
    NULL
  ),
  (
    gen_random_uuid(),
    'AGENT',
    'schedule',
    'manage',
    'agent:schedule:manage',
    'Quản lý lịch tự động AI',
    'Cho phép tạo mới, tạm dừng, kích hoạt lại và hủy lịch chạy tự động AI',
    NOW(),
    NOW(),
    1,
    NULL
  )
ON CONFLICT ("code") DO UPDATE SET
  "module" = EXCLUDED."module",
  "resource" = EXCLUDED."resource",
  "action" = EXCLUDED."action",
  "name" = EXCLUDED."name",
  "description" = EXCLUDED."description",
  "deleted_at" = NULL,
  "updated_at" = NOW();

-- Backfill strictly for system OWNER roles only.
INSERT INTO "identity"."role_permissions" ("id", "tenant_id", "role_id", "permission_id", "granted_at", "created_at", "updated_at", "version", "deleted_at")
SELECT
  gen_random_uuid(),
  r."tenant_id",
  r."id",
  p."id",
  NOW(),
  NOW(),
  NOW(),
  1,
  NULL
FROM "identity"."roles" r
CROSS JOIN "identity"."permissions" p
WHERE r."deleted_at" IS NULL
  AND r."is_system" = true
  AND r."code" = 'OWNER'
  AND p."deleted_at" IS NULL
  AND p."code" IN (
    'notification:inbox:read',
    'agent:schedule:read',
    'agent:schedule:manage'
  )
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
