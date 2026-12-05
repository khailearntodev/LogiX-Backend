import bcrypt from 'bcrypt';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../dist/generated/prisma/client.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SYSTEM_PERMISSIONS = [
  {
    code: 'fulfillment:shipment:read', module: 'FULFILLMENT', resource: 'shipment', action: 'read',
    name: 'Xem lô giao', description: 'Xem danh sách, chi tiết và thông tin trước xuất giao'
  },
  {
    code: 'fulfillment:shipment:update', module: 'FULFILLMENT', resource: 'shipment', action: 'update',
    name: 'Chuẩn bị lô giao', description: 'Ghi nhận lấy hàng và sẵn sàng giao'
  },
  {
    code: 'fulfillment:shipment:dispatch', module: 'FULFILLMENT', resource: 'shipment', action: 'execute',
    name: 'Xuất giao', description: 'Xác nhận xuất giao lô hàng'
  },
  {
    code: 'fulfillment:shipment:complete', module: 'FULFILLMENT', resource: 'shipment', action: 'complete',
    name: 'Ghi nhận kết quả giao', description: 'Ghi nhận giao thành công hoặc thất bại'
  },
  // --- Phân hệ Kho & Tồn kho (INVENTORY) ---
  {
    code: 'inventory:warehouse:read',
    module: 'INVENTORY',
    resource: 'warehouse',
    action: 'read',
    name: 'Xem thông tin kho bãi',
    description: 'Cho phép xem danh sách và chi tiết các kho bãi, sơ đồ vị trí lưu trữ',
  },
  {
    code: 'inventory:warehouse:create',
    module: 'INVENTORY',
    resource: 'warehouse',
    action: 'create',
    name: 'Tạo mới kho bãi',
    description: 'Cho phép tạo và thiết lập kho bãi mới',
  },
  {
    code: 'inventory:warehouse:update',
    module: 'INVENTORY',
    resource: 'warehouse',
    action: 'update',
    name: 'Chỉnh sửa kho bãi',
    description: 'Cho phép cập nhật thông tin và cấu hình kho bãi',
  },
  {
    code: 'inventory:warehouse:delete',
    module: 'INVENTORY',
    resource: 'warehouse',
    action: 'delete',
    name: 'Xóa kho bãi',
    description: 'Cho phép gỡ bỏ hoặc đóng cửa kho bãi',
  },
  {
    code: 'inventory:stock:read',
    module: 'INVENTORY',
    resource: 'stock',
    action: 'read',
    name: 'Xem tồn kho & kiểm kê',
    description: 'Cho phép tra cứu số lượng tồn kho theo sản phẩm, lô hàng và vị trí',
  },
  {
    code: 'inventory:stock:adjust',
    module: 'INVENTORY',
    resource: 'stock',
    action: 'update',
    name: 'Điều chỉnh tồn kho',
    description: 'Cho phép thực hiện điều chỉnh số lượng tồn kho và duyệt kết quả kiểm kê',
  },

  // --- Phân hệ Vận tải & Đội xe (TRANSPORT) ---
  {
    code: 'transport:trip:read',
    module: 'TRANSPORT',
    resource: 'trip',
    action: 'read',
    name: 'Xem chuyến xe & hành trình',
    description: 'Cho phép theo dõi lịch trình, trạng thái và vị trí các chuyến xe vận chuyển',
  },
  {
    code: 'transport:trip:create',
    module: 'TRANSPORT',
    resource: 'trip',
    action: 'create',
    name: 'Tạo chuyến xe mới',
    description: 'Cho phép lập kế hoạch và tạo mới chuyến xe vận tải',
  },
  {
    code: 'transport:trip:update',
    module: 'TRANSPORT',
    resource: 'trip',
    action: 'update',
    name: 'Cập nhật chuyến xe',
    description: 'Cho phép cập nhật manifest, phân công và trạng thái kế hoạch chuyến xe',
  },
  {
    code: 'transport:trip:dispatch',
    module: 'TRANSPORT',
    resource: 'trip',
    action: 'execute',
    name: 'Điều phối & thực thi chuyến xe',
    description: 'Cho phép điều phối phương tiện, gán tài xế và xuất phát/hoàn thành chuyến xe',
  },
  {
    code: 'transport:route:read',
    module: 'TRANSPORT',
    resource: 'route',
    action: 'read',
    name: 'Xem tuyến vận chuyển',
    description: 'Cho phép xem đề xuất, kế hoạch và lịch sử tuyến vận chuyển',
  },
  {
    code: 'transport:route:optimize',
    module: 'TRANSPORT',
    resource: 'route',
    action: 'execute',
    name: 'Tối ưu tuyến vận chuyển',
    description: 'Cho phép yêu cầu tạo đề xuất tuyến từ bộ tối ưu',
  },
  {
    code: 'transport:route:approve',
    module: 'TRANSPORT',
    resource: 'route',
    action: 'approve',
    name: 'Duyệt tuyến vận chuyển',
    description: 'Cho phép duyệt hoặc thay thế tuyến sau khi xác nhận',
  },
  {
    code: 'transport:driver:read',
    module: 'TRANSPORT',
    resource: 'driver',
    action: 'read',
    name: 'Xem chuyến được giao',
    description: 'Cho phép đọc chuyến và điểm giao theo phạm vi tài xế được phép',
  },
  {
    code: 'transport:driver:update',
    module: 'TRANSPORT',
    resource: 'driver',
    action: 'update',
    name: 'Ghi nhận kết quả chuyến',
    description: 'Cho phép tài xế ghi nhận đến điểm và kết quả giao theo quyền sở hữu',
  },
  {
    code: 'transport:vehicle:read',
    module: 'TRANSPORT',
    resource: 'vehicle',
    action: 'read',
    name: 'Xem danh sách phương tiện',
    description: 'Cho phép xem danh sách và chi tiết phương tiện vận tải của tổ chức',
  },
  {
    code: 'transport:vehicle:manage',
    module: 'TRANSPORT',
    resource: 'vehicle',
    action: 'manage',
    name: 'Quản lý phương tiện & tài xế',
    description: 'Cho phép thêm mới, bảo dưỡng và quản lý hồ sơ phương tiện, tài xế',
  },
  {
    code: 'master-data:driver:read',
    module: 'MASTER_DATA',
    resource: 'driver',
    action: 'read',
    name: 'Xem hồ sơ tài xế',
    description: 'Cho phép tra cứu hồ sơ tài xế và dữ liệu tên qua Identity',
  },
  {
    code: 'master-data:driver:manage',
    module: 'MASTER_DATA',
    resource: 'driver',
    action: 'manage',
    name: 'Quản lý hồ sơ tài xế',
    description: 'Cho phép tạo, cập nhật, kích hoạt và vô hiệu hóa hồ sơ tài xế',
  },
  {
    code: 'master-data:customer:read',
    module: 'MASTER_DATA',
    resource: 'customer',
    action: 'read',
    name: 'Xem danh mục khách hàng',
    description: 'Cho phép xem danh sách, chi tiết và địa chỉ giao nhận của khách hàng',
  },
  {
    code: 'master-data:customer:manage',
    module: 'MASTER_DATA',
    resource: 'customer',
    action: 'manage',
    name: 'Quản lý danh mục khách hàng',
    description: 'Cho phép tạo mới, cập nhật, kích hoạt và vô hiệu hóa khách hàng cùng địa chỉ giao hàng',
  },
  {
    code: 'master-data:product:read',
    module: 'MASTER_DATA',
    resource: 'product',
    action: 'read',
    name: 'Xem danh mục sản phẩm',
    description: 'Cho phép xem danh sách và thông số quy cách sản phẩm (SKU)',
  },
  {
    code: 'master-data:product:manage',
    module: 'MASTER_DATA',
    resource: 'product',
    action: 'manage',
    name: 'Quản lý danh mục sản phẩm',
    description: 'Cho phép tạo mới, cập nhật, kích hoạt và vô hiệu hóa sản phẩm (SKU)',
  },

  // --- Phân hệ Quản lý Đơn hàng (ORDER) ---
  {
    code: 'order:sales-order:read',
    module: 'ORDER',
    resource: 'sales_order',
    action: 'read',
    name: 'Xem danh sách đơn hàng',
    description: 'Cho phép tra cứu và xem chi tiết các đơn hàng bán hàng/vận chuyển',
  },
  {
    code: 'order:sales-order:create',
    module: 'ORDER',
    resource: 'sales_order',
    action: 'create',
    name: 'Tạo đơn hàng mới',
    description: 'Cho phép tạo mới đơn hàng trong hệ thống',
  },
  {
    code: 'order:sales-order:update',
    module: 'ORDER',
    resource: 'sales_order',
    action: 'update',
    name: 'Chỉnh sửa đơn hàng',
    description: 'Cho phép chỉnh sửa thông tin chi tiết đơn hàng trước khi duyệt',
  },
  {
    code: 'order:sales-order:approve',
    module: 'ORDER',
    resource: 'sales_order',
    action: 'approve',
    name: 'Duyệt đơn hàng',
    description: 'Cho phép phê duyệt đơn hàng để chuyển sang giai đoạn xử lý kho và giao hàng',
  },
  {
    code: 'order:sales-order:cancel',
    module: 'ORDER',
    resource: 'sales_order',
    action: 'delete',
    name: 'Hủy đơn hàng',
    description: 'Cho phép hủy bỏ đơn hàng không còn hợp lệ',
  },

  // --- Phân hệ Quản trị Tổ chức & Phân quyền (IAM) ---
  {
    code: 'iam:role:read',
    module: 'IAM',
    resource: 'role',
    action: 'read',
    name: 'Xem danh sách vai trò',
    description: 'Cho phép xem danh sách vai trò và quyền hạn được gán trong tổ chức',
  },
  {
    code: 'iam:role:manage',
    module: 'IAM',
    resource: 'role',
    action: 'manage',
    name: 'Quản lý vai trò & ma trận quyền',
    description: 'Cho phép tạo, sửa, xóa và tùy biến ma trận quyền cho các vai trò của tổ chức',
  },
  {
    code: 'iam:member:read',
    module: 'IAM',
    resource: 'member',
    action: 'read',
    name: 'Xem danh sách thành viên',
    description: 'Cho phép xem danh sách thành viên và các vai trò của họ trong tổ chức',
  },
  {
    code: 'iam:member:invite',
    module: 'IAM',
    resource: 'member',
    action: 'create',
    name: 'Mời thành viên mới',
    description: 'Cho phép mời nhân sự tham gia vào tổ chức',
  },
  {
    code: 'iam:member:assign-role',
    module: 'IAM',
    resource: 'member',
    action: 'update',
    name: 'Gán vai trò thành viên',
    description: 'Cho phép thay đổi hoặc gán các vai trò nghiệp vụ cho thành viên',
  },
  {
    code: 'iam:member:remove',
    module: 'IAM',
    resource: 'member',
    action: 'delete',
    name: 'Xóa thành viên khỏi tổ chức',
    description: 'Cho phép thu hồi quyền truy cập và gỡ bỏ thành viên khỏi tổ chức',
  },
  {
    code: 'iam:organization:manage',
    module: 'IAM',
    resource: 'organization',
    action: 'manage',
    name: 'Quản lý hồ sơ tổ chức',
    description: 'Cho phép cập nhật tên, logo và hồ sơ pháp lý của tổ chức',
  },
  {
    code: 'iam:ai-instructions:manage',
    module: 'IAM',
    resource: 'ai_instructions',
    action: 'manage',
    name: 'Cấu hình chỉ dẫn AI của tổ chức',
    description: 'Cho phép cập nhật, bật/tắt và khôi phục mặc định bộ chỉ dẫn AI của tổ chức',
  },

  // --- Phân hệ Dự báo Nhu cầu (FORECAST) ---
  {
    code: 'forecast:read',
    module: 'FORECAST',
    resource: 'demand_forecast',
    action: 'read',
    name: 'Xem dự báo nhu cầu',
    description: 'Cho phép xem kết quả dự báo nhu cầu SKU theo kho và cảnh báo thiếu hàng',
  },
  {
    code: 'forecast:run',
    module: 'FORECAST',
    resource: 'demand_forecast',
    action: 'execute',
    name: 'Chạy dự báo nhu cầu',
    description: 'Cho phép kích hoạt chạy mô hình dự báo nhu cầu Prophet theo kho và sản phẩm',
  },

  // --- Phân hệ Báo cáo & Thống kê (REPORT) ---
  {
    code: 'report:analytics:read',
    module: 'REPORT',
    resource: 'analytics',
    action: 'read',
    name: 'Xem báo cáo & số liệu phân tích',
    description: 'Cho phép xem các bảng điều khiển thống kê và báo cáo hiệu suất vận hành',
  },
  {
    code: 'report:export:execute',
    module: 'REPORT',
    resource: 'export',
    action: 'execute',
    name: 'Xuất dữ liệu báo cáo',
    description: 'Cho phép xuất dữ liệu ra file Excel/CSV/PDF',
  },
  {
    code: 'agent:model-config:read',
    module: 'AGENT',
    resource: 'model_config',
    action: 'read',
    name: 'Xem cấu hình mô hình AI',
    description: 'Cho phép xem provider và model AI đang được tenant sử dụng',
  },
  {
    code: 'agent:model-config:manage',
    module: 'AGENT',
    resource: 'model_config',
    action: 'manage',
    name: 'Quản lý cấu hình mô hình AI',
    description: 'Cho phép thay đổi provider và model AI của tenant',
  },

  // --- Phân hệ Thông báo (NOTIFICATION) ---
  {
    code: 'notification:inbox:read',
    module: 'NOTIFICATION',
    resource: 'inbox',
    action: 'read',
    name: 'Xem hộp thư thông báo',
    description: 'Cho phép xem danh sách thông báo cá nhân, đánh dấu đã đọc và lưu trữ thông báo',
  },
  {
    code: 'notification:broadcast:send',
    module: 'NOTIFICATION',
    resource: 'broadcast',
    action: 'send',
    name: 'Gửi thông báo toàn tổ chức',
    description: 'Cho phép quản trị viên gửi thông báo chủ động tới thành viên trong tổ chức',
  },
  {
    code: 'notification:broadcast:read',
    module: 'NOTIFICATION',
    resource: 'broadcast',
    action: 'read',
    name: 'Xem lịch sử gửi thông báo',
    description: 'Cho phép xem danh sách, trạng thái và thống kê các đợt gửi thông báo của tổ chức',
  },
  {
    code: 'agent:conversation:read',
    module: 'AGENT',
    resource: 'conversation',
    action: 'read',
    name: 'Xem hội thoại AI của tổ chức',
    description: 'Cho phép xem, lọc và đọc chi tiết các cuộc hội thoại AI thuộc tổ chức ở chế độ chỉ đọc',
  },
  {
    code: 'agent:conversation:manage',
    module: 'AGENT',
    resource: 'conversation',
    action: 'manage',
    name: 'Quản lý hội thoại AI của tổ chức',
    description: 'Cho phép đổi tiêu đề, lưu trữ và xóa mềm các cuộc hội thoại AI thuộc tổ chức',
  },
  {
    code: 'agent:schedule:read',
    module: 'AGENT',
    resource: 'schedule',
    action: 'read',
    name: 'Xem lịch tự động AI',
    description: 'Cho phép xem danh sách lịch chạy tự động AI và lịch sử thực thi',
  },
  {
    code: 'agent:schedule:manage',
    module: 'AGENT',
    resource: 'schedule',
    action: 'manage',
    name: 'Quản lý lịch tự động AI',
    description: 'Cho phép tạo mới, tạm dừng, kích hoạt lại và hủy lịch chạy tự động AI',
  },

  // --- Phân hệ Nhật ký Kiểm toán (AUDIT) ---
  {
    code: 'audit:log:read',
    module: 'AUDIT',
    resource: 'log',
    action: 'read',
    name: 'Xem nhật ký kiểm toán',
    description: 'Cho phép tra cứu nhật ký kiểm toán bất biến và truy vết chuỗi sự kiện theo phạm vi tổ chức ở chế độ chỉ đọc',
  },
];

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run seed');
  }

  const adapter = new PrismaPg({ connectionString });
  const prisma = new PrismaClient({ adapter });

  console.log('🚀 Bắt đầu quá trình seed dữ liệu Identity Service...');

  // 1. Seed System Permissions
  console.log(`📦 Đang seed ${SYSTEM_PERMISSIONS.length} quyền hệ thống...`);
  let permUpsertedCount = 0;
  for (const perm of SYSTEM_PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code: perm.code },
      update: {
        module: perm.module,
        resource: perm.resource,
        action: perm.action,
        name: perm.name,
        description: perm.description,
        deletedAt: null,
      },
      create: {
        code: perm.code,
        module: perm.module,
        resource: perm.resource,
        action: perm.action,
        name: perm.name,
        description: perm.description,
      },
    });
    permUpsertedCount++;
  }
  console.log(`✅ Đã seed thành công ${permUpsertedCount} quyền hệ thống.`);

  // 2. Seed SUPER_ADMIN account
  const superAdminEmail = process.env.SUPER_ADMIN_EMAIL || 'superadmin@logix.vn';
  const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD || 'SuperAdmin@123456';
  const passwordHash = await bcrypt.hash(superAdminPassword, 10);

  console.log(`👑 Đang kiểm tra/seed tài khoản SUPER_ADMIN: ${superAdminEmail}...`);
  const superAdminUser = await prisma.user.upsert({
    where: { email: superAdminEmail },
    update: {
      isSuperAdmin: true,
      status: 'ACTIVE',
      displayName: 'System Super Administrator',
      deletedAt: null,
    },
    create: {
      email: superAdminEmail,
      passwordHash,
      displayName: 'System Super Administrator',
      status: 'ACTIVE',
      isSuperAdmin: true,
    },
  });

  console.log(`✅ Tài khoản SUPER_ADMIN sẵn sàng: ID=${superAdminUser.id}, isSuperAdmin=${superAdminUser.isSuperAdmin}`);

  // 3. Seed default organization (Tenant) & system roles so SUPER_ADMIN can log in on fresh DBs
  const defaultTenantCode = process.env.DEFAULT_TENANT_CODE || 'LOGIX_DEFAULT';
  const defaultTenantName = process.env.DEFAULT_TENANT_NAME || 'LogiX Logistics';

  let defaultTenant = await prisma.tenant.findFirst({
    where: { code: defaultTenantCode, deletedAt: null },
  });

  if (!defaultTenant) {
    defaultTenant = await prisma.tenant.create({
      data: {
        code: defaultTenantCode,
        name: defaultTenantName,
        status: 'ACTIVE',
        settings: {},
      },
    });
    console.log(`🏢 Đã tạo tổ chức mặc định: ${defaultTenant.name} (${defaultTenant.code}, ID=${defaultTenant.id})`);
  } else {
    console.log(`🏢 Tổ chức mặc định đã tồn tại: ${defaultTenant.name} (${defaultTenant.code}, ID=${defaultTenant.id})`);
  }

  const allPermissions = await prisma.permission.findMany({
    where: { deletedAt: null },
    select: { id: true, code: true, action: true },
  });

  const ownerRole = await prisma.role.upsert({
    where: { tenantId_code: { tenantId: defaultTenant.id, code: 'OWNER' } },
    update: { name: 'Chủ sở hữu tổ chức', isSystem: true, deletedAt: null },
    create: {
      tenantId: defaultTenant.id,
      code: 'OWNER',
      name: 'Chủ sở hữu tổ chức',
      description: 'Toàn quyền quản trị tổ chức',
      isSystem: true,
    },
  });

  const adminRole = await prisma.role.upsert({
    where: { tenantId_code: { tenantId: defaultTenant.id, code: 'ADMIN' } },
    update: { name: 'Quản trị viên', isSystem: true, deletedAt: null },
    create: {
      tenantId: defaultTenant.id,
      code: 'ADMIN',
      name: 'Quản trị viên',
      description: 'Quản trị vận hành và người dùng trong tổ chức',
      isSystem: true,
    },
  });

  const memberRole = await prisma.role.upsert({
    where: { tenantId_code: { tenantId: defaultTenant.id, code: 'MEMBER' } },
    update: { name: 'Thành viên', isSystem: true, deletedAt: null },
    create: {
      tenantId: defaultTenant.id,
      code: 'MEMBER',
      name: 'Thành viên',
      description: 'Thành viên vận hành cơ bản',
      isSystem: true,
    },
  });

  if (allPermissions.length > 0) {
    const ownerOnlyCodes = new Set([
      'notification:inbox:read',
      'agent:conversation:read',
      'agent:conversation:manage',
      'agent:schedule:read',
      'agent:schedule:manage',
      'audit:log:read',
    ]);
    const memberRestrictedCodes = new Set([
      'master-data:driver:read',
      'transport:driver:read',
      ...ownerOnlyCodes,
    ]);

    const adminPermissions = allPermissions.filter((p) => !ownerOnlyCodes.has(p.code));
    const memberPermissions = allPermissions.filter(
      (p) => p.action === 'read' && !memberRestrictedCodes.has(p.code),
    );

    await prisma.rolePermission.createMany({
      data: [
        ...allPermissions.map((p) => ({
          tenantId: defaultTenant.id,
          roleId: ownerRole.id,
          permissionId: p.id,
          grantedBy: superAdminUser.id,
        })),
        ...adminPermissions.map((p) => ({
          tenantId: defaultTenant.id,
          roleId: adminRole.id,
          permissionId: p.id,
          grantedBy: superAdminUser.id,
        })),
        ...memberPermissions.map((p) => ({
          tenantId: defaultTenant.id,
          roleId: memberRole.id,
          permissionId: p.id,
          grantedBy: superAdminUser.id,
        })),
      ],
      skipDuplicates: true,
    });
  }

  await prisma.userTenant.upsert({
    where: {
      userId_tenantId: {
        userId: superAdminUser.id,
        tenantId: defaultTenant.id,
      },
    },
    update: { role: 'OWNER', status: 'ACTIVE', isDefault: true, deletedAt: null },
    create: {
      userId: superAdminUser.id,
      tenantId: defaultTenant.id,
      role: 'OWNER',
      status: 'ACTIVE',
      isDefault: true,
    },
  });

  await prisma.userRole.upsert({
    where: {
      tenantId_userId_roleId: {
        tenantId: defaultTenant.id,
        userId: superAdminUser.id,
        roleId: ownerRole.id,
      },
    },
    update: { deletedAt: null },
    create: {
      tenantId: defaultTenant.id,
      userId: superAdminUser.id,
      roleId: ownerRole.id,
      grantedBy: superAdminUser.id,
    },
  });

  console.log('🎉 Hoàn thành seed dữ liệu Identity Service!');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('❌ Lỗi khi seed dữ liệu:', err);
    process.exit(1);
  });
}
