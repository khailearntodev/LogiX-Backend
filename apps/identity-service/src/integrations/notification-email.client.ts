import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  signInternalServiceToken,
} from '@logix/auth';
import { ServiceId } from '@logix/common';

export interface SendInvitationEmailOptions {
  tenantId: string;
  toEmail: string;
  inviterName: string;
  tenantName: string;
  roles: Array<{ name: string; code: string }>;
  inviteLink: string;
  expiresAt?: Date | string;
}

export interface SendResetPasswordEmailOptions {
  tenantId: string;
  toEmail: string;
  displayName: string;
  resetLink: string;
  expiresAt?: Date | string;
}

export interface SendContactLeadReplyEmailOptions {
  toEmail: string;
  recipientName: string;
  companyName: string;
  subject: string;
  message: string;
}

type InternalEmailTemplate =
  | 'TENANT_INVITATION'
  | 'RESET_PASSWORD'
  | 'CONTACT_LEAD_REPLY';

const DEFAULT_NOTIFICATION_SERVICE_URL = 'http://localhost:3007';
const DEFAULT_NOTIFICATION_REQUEST_TIMEOUT_MS = 10_000;

function maskEmail(email: string): string {
  const atIndex = email.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * Internal HTTP client for delegating transactional email rendering and SMTP
 * delivery from `identity-service` to `notification-service`.
 */
@Injectable()
export class NotificationEmailClient {
  private readonly logger = new Logger(NotificationEmailClient.name);
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = (
      config.get<string>('NOTIFICATION_SERVICE_URL') ??
      DEFAULT_NOTIFICATION_SERVICE_URL
    ).replace(/\/$/, '');
    this.secret = config.getOrThrow<string>('INTERNAL_SERVICE_JWT_SECRET');
    this.timeoutMs =
      config.get<number>('NOTIFICATION_REQUEST_TIMEOUT_MS') ??
      DEFAULT_NOTIFICATION_REQUEST_TIMEOUT_MS;
  }

  async sendInvitationEmail(
    options: SendInvitationEmailOptions,
  ): Promise<boolean> {
    return this.sendTemplateEmail({
      tenantId: options.tenantId,
      template: 'TENANT_INVITATION',
      toEmail: options.toEmail,
      variables: {
        inviterName: options.inviterName,
        tenantName: options.tenantName,
        roles: options.roles,
        inviteLink: options.inviteLink,
        ...(options.expiresAt
          ? { expiresAt: toIsoString(options.expiresAt) }
          : {}),
      },
    });
  }

  async sendResetPasswordEmail(
    options: SendResetPasswordEmailOptions,
  ): Promise<boolean> {
    return this.sendTemplateEmail({
      tenantId: options.tenantId,
      template: 'RESET_PASSWORD',
      toEmail: options.toEmail,
      variables: {
        displayName: options.displayName,
        resetLink: options.resetLink,
        ...(options.expiresAt
          ? { expiresAt: toIsoString(options.expiresAt) }
          : {}),
      },
    });
  }

  async sendContactLeadReplyEmail(
    options: SendContactLeadReplyEmailOptions,
  ): Promise<boolean> {
    return this.sendTemplateEmail({
      tenantId: 'platform',
      template: 'CONTACT_LEAD_REPLY',
      toEmail: options.toEmail,
      variables: {
        recipientName: options.recipientName,
        companyName: options.companyName,
        subject: options.subject,
        message: options.message,
      },
    });
  }

  private async sendTemplateEmail(params: {
    tenantId: string;
    template: InternalEmailTemplate;
    toEmail: string;
    variables: Record<string, unknown>;
  }): Promise<boolean> {
    const token = signInternalServiceToken({
      service: ServiceId.IDENTITY_SERVICE,
      audience: ServiceId.NOTIFICATION_SERVICE,
      tenantId: params.tenantId,
      secret: this.secret,
      ttlSeconds: 60,
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(
        `${this.baseUrl}/api/v1/internal/emails/send`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [INTERNAL_SERVICE_TOKEN_HEADER]: token,
          },
          body: JSON.stringify({
            template: params.template,
            toEmail: params.toEmail,
            variables: params.variables,
          }),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        this.logger.error({
          status: response.status,
          template: params.template,
          toEmail: maskEmail(params.toEmail),
          tenantId: params.tenantId,
          message: 'Notification service rejected internal email request',
        });
        return false;
      }

      const payload: unknown = await response.json();
      if (
        typeof payload !== 'object' ||
        payload === null ||
        !('delivered' in payload) ||
        typeof (payload as { delivered: unknown }).delivered !== 'boolean'
      ) {
        this.logger.error({
          template: params.template,
          toEmail: maskEmail(params.toEmail),
          tenantId: params.tenantId,
          message: 'Notification service returned invalid email response',
        });
        return false;
      }

      const result = payload as {
        delivered: boolean;
        messageId?: string;
        errorCode?: string;
      };

      if (result.delivered) {
        this.logger.log({
          template: params.template,
          toEmail: maskEmail(params.toEmail),
          messageId: result.messageId ?? '',
          message: 'Delegated email delivery via notification-service',
        });
        return true;
      }

      this.logger.warn({
        template: params.template,
        toEmail: maskEmail(params.toEmail),
        errorCode: result.errorCode ?? 'UNKNOWN',
        message: 'Notification service reported email was not delivered',
      });
      return false;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({
        template: params.template,
        toEmail: maskEmail(params.toEmail),
        tenantId: params.tenantId,
        error: message,
        message: 'Failed to reach notification-service internal email endpoint',
      });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }
}
