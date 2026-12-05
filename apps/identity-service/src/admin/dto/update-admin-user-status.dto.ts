import { IsIn } from 'class-validator';

export const ADMIN_MUTABLE_USER_STATUSES = ['ACTIVE', 'LOCKED'] as const;
export type AdminMutableUserStatus = (typeof ADMIN_MUTABLE_USER_STATUSES)[number];

export class UpdateAdminUserStatusDto {
  @IsIn(ADMIN_MUTABLE_USER_STATUSES, {
    message: 'Trạng thái tài khoản chỉ chấp nhận ACTIVE hoặc LOCKED',
  })
  status!: AdminMutableUserStatus;
}
