import { IsEmail, IsIn, IsObject, MaxLength } from 'class-validator';
import {
  EMAIL_TEMPLATE_KEYS,
  type EmailTemplateKey,
} from '../templates/index.js';

export class SendInternalEmailDto {
  @IsIn(EMAIL_TEMPLATE_KEYS, { message: 'Mẫu email không hợp lệ' })
  template!: EmailTemplateKey;

  @IsEmail({}, { message: 'Địa chỉ email người nhận không hợp lệ' })
  @MaxLength(320, {
    message: 'Địa chỉ email người nhận không được vượt quá 320 ký tự',
  })
  toEmail!: string;

  @IsObject({ message: 'Dữ liệu mẫu email phải là đối tượng JSON' })
  variables!: Record<string, unknown>;
}
