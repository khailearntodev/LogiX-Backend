import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import {
  EMAIL_TEMPLATES,
  type EmailTemplateKey,
  type EmailTemplateVariablesMap,
} from './templates/index.js';

const httpUrlSchema = z
  .string()
  .trim()
  .url({ message: 'Liên kết không đúng định dạng URL' })
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  }, 'Liên kết phải sử dụng giao thức http hoặc https');

const invitationVariablesSchema = z
  .object({
    inviterName: z.string().trim().min(1).max(200),
    tenantName: z.string().trim().min(1).max(200),
    roles: z.array(
      z
        .object({
          name: z.string().trim().min(1).max(100),
          code: z.string().trim().min(1).max(100),
        })
        .strict(),
    ),
    inviteLink: httpUrlSchema,
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

const resetPasswordVariablesSchema = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    resetLink: httpUrlSchema,
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

const contactLeadReplyVariablesSchema = z
  .object({
    recipientName: z.string().trim().min(1).max(200),
    companyName: z.string().trim().min(1).max(255),
    subject: z.string().trim().min(1).max(200),
    message: z.string().trim().min(1).max(5000),
  })
  .strict();

const TEMPLATE_VARIABLE_SCHEMAS: Record<EmailTemplateKey, z.ZodTypeAny> = {
  [EMAIL_TEMPLATES.TENANT_INVITATION]: invitationVariablesSchema,
  [EMAIL_TEMPLATES.RESET_PASSWORD]: resetPasswordVariablesSchema,
  [EMAIL_TEMPLATES.CONTACT_LEAD_REPLY]: contactLeadReplyVariablesSchema,
};

/**
 * Strictly validates dynamic template variables against the schema for `template`,
 * rejecting unknown keys, malformed fields, and non-HTTP(S) links.
 */
export function validateTemplateVariables<K extends EmailTemplateKey>(
  template: K,
  variables: Record<string, unknown>,
): EmailTemplateVariablesMap[K] {
  const schema = TEMPLATE_VARIABLE_SCHEMAS[template];
  const parsed = schema.safeParse(variables);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : 'variables';
        return `${path}: ${issue.message}`;
      })
      .join('; ');
    throw new BadRequestException(
      `Dữ liệu mẫu email không hợp lệ (${details})`,
    );
  }
  return parsed.data as EmailTemplateVariablesMap[K];
}
