import type { Transporter } from 'nodemailer';
import type SMTPPool from 'nodemailer/lib/smtp-pool/index.js';
import type {
  EmailTemplateKey,
  EmailTemplateVariablesMap,
} from './templates/index.js';

export type EmailDeliveryErrorCode =
  | 'EMAIL_DISABLED'
  | 'SMTP_NOT_CONFIGURED'
  | 'SMTP_SEND_FAILED';

export type SendEmailResult =
  | { delivered: true; messageId: string }
  | { delivered: false; errorCode: EmailDeliveryErrorCode };

export interface SendRawEmailOptions {
  toEmail: string;
  subject: string;
  html: string;
  includeLogo?: boolean;
  context?: {
    template?: string;
    callerService?: string;
    tenantId?: string;
  };
}

export interface SendTemplateEmailOptions<
  K extends EmailTemplateKey = EmailTemplateKey,
> {
  template: K;
  toEmail: string;
  variables: EmailTemplateVariablesMap[K];
  callerService?: string;
  tenantId?: string;
}

export const MAIL_TRANSPORTER_FACTORY = Symbol('MAIL_TRANSPORTER_FACTORY');

export type MailTransporterFactory = (options: SMTPPool.Options) => Transporter;
