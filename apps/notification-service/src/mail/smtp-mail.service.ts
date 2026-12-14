import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPPool from 'nodemailer/lib/smtp-pool/index.js';
import {
  MAIL_TRANSPORTER_FACTORY,
  type MailTransporterFactory,
  type SendEmailResult,
  type SendRawEmailOptions,
  type SendTemplateEmailOptions,
} from './mail.types.js';
import {
  renderEmailTemplate,
  type EmailTemplateKey,
} from './templates/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function maskEmail(email: string): string {
  const atIndex = email.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

/**
 * Owns SMTP transporter lifecycle and transactional/system email rendering
 * inside `notification-service`. Never logs raw template variables or tokens.
 */
@Injectable()
export class SmtpMailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SmtpMailService.name);
  private transporter: Transporter | null = null;
  private emailEnabled = true;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @Inject(MAIL_TRANSPORTER_FACTORY)
    private readonly transporterFactory?: MailTransporterFactory,
  ) {}

  onModuleInit(): void {
    this.initTransporter();
  }

  onModuleDestroy(): void {
    if (this.transporter) {
      this.transporter.close();
      this.transporter = null;
    }
  }

  private initTransporter(): void {
    this.emailEnabled = this.config.get<boolean>('EMAIL_ENABLED') ?? true;
    if (!this.emailEnabled) {
      this.logger.log({
        message: 'Email delivery disabled via EMAIL_ENABLED=false',
      });
      return;
    }

    const host = this.config.get<string>('SMTP_HOST') ?? 'smtp.gmail.com';
    const port = this.config.get<number>('SMTP_PORT') ?? 465;
    const configuredSecure = this.config.get<boolean>('SMTP_SECURE');
    const secure = configuredSecure ?? port === 465;
    const user = this.config.get<string>('SMTP_USER');
    const pass = this.config.get<string>('SMTP_PASS');
    const maxConnections =
      this.config.get<number>('SMTP_POOL_MAX_CONNECTIONS') ?? 5;
    const maxMessages = this.config.get<number>('SMTP_POOL_MAX_MESSAGES') ?? 100;

    if (!user || !pass) {
      this.logger.warn({
        message:
          'SMTP_USER or SMTP_PASS is not configured; email delivery is disabled',
      });
      return;
    }

    try {
      const poolOptions: SMTPPool.Options = {
        pool: true,
        host,
        port,
        secure,
        auth: { user, pass },
        maxConnections,
        maxMessages,
      };
      const create = this.transporterFactory ?? nodemailer.createTransport;
      this.transporter = create(poolOptions);

      this.logger.log({
        host,
        port,
        secure,
        user: maskEmail(user),
        message: 'Initialized SMTP mail transporter',
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({
        error: message,
        message: 'Failed to initialize SMTP mail transporter',
      });
      this.transporter = null;
    }
  }

  private getLogoAttachment() {
    const candidatePaths = [
      path.resolve(process.cwd(), 'assets/logo_logix.png'),
      path.resolve(
        process.cwd(),
        'apps/notification-service/assets/logo_logix.png',
      ),
      path.resolve(__dirname, '../../assets/logo_logix.png'),
      path.resolve(__dirname, '../../../assets/logo_logix.png'),
    ];

    for (const candidate of candidatePaths) {
      if (fs.existsSync(candidate)) {
        return [
          {
            filename: 'logo_logix.png',
            path: candidate,
            cid: 'logix-logo',
          },
        ];
      }
    }
    return [];
  }

  async verifyConnection(): Promise<boolean> {
    if (!this.emailEnabled || !this.transporter) {
      return false;
    }
    try {
      await this.transporter.verify();
      this.logger.log({ message: 'Verified SMTP server connection' });
      return true;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({
        error: message,
        message: 'SMTP server verification failed',
      });
      return false;
    }
  }

  async sendRawEmail(options: SendRawEmailOptions): Promise<SendEmailResult> {
    if (!this.emailEnabled) {
      this.logger.warn({
        template: options.context?.template,
        toEmail: maskEmail(options.toEmail),
        message: 'Skipped email send because EMAIL_ENABLED=false',
      });
      return { delivered: false, errorCode: 'EMAIL_DISABLED' };
    }

    if (!this.transporter) {
      this.logger.error({
        template: options.context?.template,
        toEmail: maskEmail(options.toEmail),
        message: 'Cannot send email because SMTP is not configured',
      });
      return { delivered: false, errorCode: 'SMTP_NOT_CONFIGURED' };
    }

    const fromName =
      this.config.get<string>('MAIL_FROM_NAME') ?? 'LogiX Platform';
    const fromAddress =
      this.config.get<string>('MAIL_FROM_ADDRESS') ??
      this.config.get<string>('SMTP_USER');
    const attachments =
      options.includeLogo === false ? [] : this.getLogoAttachment();

    try {
      const info = await this.transporter.sendMail({
        from: `"${fromName}" <${fromAddress}>`,
        to: options.toEmail,
        subject: options.subject,
        html: options.html,
        attachments,
      });

      const messageId =
        typeof info?.messageId === 'string' ? info.messageId : '';

      this.logger.log({
        template: options.context?.template,
        toEmail: maskEmail(options.toEmail),
        callerService: options.context?.callerService,
        tenantId: options.context?.tenantId,
        messageId,
        message: 'Sent email via SMTP',
      });

      return { delivered: true, messageId };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({
        template: options.context?.template,
        toEmail: maskEmail(options.toEmail),
        callerService: options.context?.callerService,
        tenantId: options.context?.tenantId,
        error: message,
        message: 'Failed to send email via SMTP',
      });
      return { delivered: false, errorCode: 'SMTP_SEND_FAILED' };
    }
  }

  async sendTemplateEmail<K extends EmailTemplateKey>(
    options: SendTemplateEmailOptions<K>,
  ): Promise<SendEmailResult> {
    const { subject, html } = renderEmailTemplate(
      options.template,
      options.toEmail,
      options.variables,
    );

    return this.sendRawEmail({
      toEmail: options.toEmail,
      subject,
      html,
      context: {
        template: options.template,
        callerService: options.callerService,
        tenantId: options.tenantId,
      },
    });
  }
}
