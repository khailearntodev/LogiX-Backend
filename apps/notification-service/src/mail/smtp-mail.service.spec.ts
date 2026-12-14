import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Transporter } from 'nodemailer';
import type { MailTransporterFactory } from './mail.types.js';
import { SmtpMailService } from './smtp-mail.service.js';
import { EMAIL_TEMPLATES } from './templates/index.js';

function createConfigService(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    EMAIL_ENABLED: true,
    SMTP_HOST: 'smtp.gmail.com',
    SMTP_PORT: 465,
    SMTP_SECURE: true,
    SMTP_USER: 'mailer@logix.vn',
    SMTP_PASS: 'app-secret-pass',
    MAIL_FROM_NAME: 'LogiX Platform',
    MAIL_FROM_ADDRESS: 'noreply@logix.vn',
    SMTP_POOL_MAX_CONNECTIONS: 5,
    SMTP_POOL_MAX_MESSAGES: 100,
    ...overrides,
  };
  return {
    get: vi.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('SmtpMailService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns EMAIL_DISABLED without constructing a transporter when EMAIL_ENABLED=false', async () => {
    const factory = vi.fn();
    const service = new SmtpMailService(
      createConfigService({ EMAIL_ENABLED: false }),
      factory as unknown as MailTransporterFactory,
    );

    service.onModuleInit();
    const result = await service.sendTemplateEmail({
      template: EMAIL_TEMPLATES.RESET_PASSWORD,
      toEmail: 'user@logix.test',
      variables: {
        displayName: 'User',
        resetLink: 'https://app.logix.vn/reset?token=secret-token',
      },
    });

    expect(factory).not.toHaveBeenCalled();
    expect(result).toEqual({ delivered: false, errorCode: 'EMAIL_DISABLED' });
  });

  it('returns SMTP_NOT_CONFIGURED when SMTP_USER or SMTP_PASS is missing', async () => {
    const factory = vi.fn();
    const service = new SmtpMailService(
      createConfigService({ SMTP_USER: undefined, SMTP_PASS: undefined }),
      factory as unknown as MailTransporterFactory,
    );

    service.onModuleInit();
    const result = await service.sendTemplateEmail({
      template: EMAIL_TEMPLATES.CONTACT_LEAD_REPLY,
      toEmail: 'lead@company.vn',
      variables: {
        recipientName: 'Lead',
        companyName: 'ABC',
        subject: 'Demo',
        message: 'Hello',
      },
    });

    expect(factory).not.toHaveBeenCalled();
    expect(result).toEqual({ delivered: false, errorCode: 'SMTP_NOT_CONFIGURED' });
  });

  it('sends rendered template with inline logo attachment and never logs secret links', async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: '<msg-123@logix.vn>' });
    const close = vi.fn();
    const verify = vi.fn().mockResolvedValue(true);
    const factory = vi.fn(
      () => ({ sendMail, close, verify }) as unknown as Transporter,
    );

    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const service = new SmtpMailService(
      createConfigService(),
      factory as unknown as MailTransporterFactory,
    );
    service.onModuleInit();

    expect(await service.verifyConnection()).toBe(true);

    const secretLink = 'https://app.logix.vn/reset-password?token=raw-secret-token-xyz';
    const result = await service.sendTemplateEmail({
      template: EMAIL_TEMPLATES.RESET_PASSWORD,
      toEmail: 'alice@example.com',
      variables: {
        displayName: 'Alice',
        resetLink: secretLink,
      },
      callerService: 'identity-service',
      tenantId: 'tenant-1',
    });

    expect(result).toEqual({ delivered: true, messageId: '<msg-123@logix.vn>' });
    expect(factory).toHaveBeenCalledWith({
      pool: true,
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: 'mailer@logix.vn', pass: 'app-secret-pass' },
      maxConnections: 5,
      maxMessages: 100,
    });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mailCall = sendMail.mock.calls[0][0];
    expect(mailCall.from).toBe('"LogiX Platform" <noreply@logix.vn>');
    expect(mailCall.to).toBe('alice@example.com');
    expect(mailCall.subject).toBe('[LogiX] Yêu cầu khôi phục mật khẩu tài khoản');
    expect(mailCall.html).toContain(secretLink);
    expect(mailCall.attachments).toEqual([
      expect.objectContaining({
        filename: 'logo_logix.png',
        cid: 'logix-logo',
      }),
    ]);

    const serializedLogs = JSON.stringify([
      ...logSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]);
    expect(serializedLogs).not.toContain('raw-secret-token-xyz');
    expect(serializedLogs).not.toContain('app-secret-pass');
    expect(serializedLogs).not.toContain('alice@example.com');

    service.onModuleDestroy();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns SMTP_SEND_FAILED when transporter sendMail throws', async () => {
    const sendMail = vi.fn().mockRejectedValue(new Error('SMTP connection timeout'));
    const factory = vi.fn(() => ({ sendMail, close: vi.fn() }) as unknown as Transporter);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const service = new SmtpMailService(
      createConfigService(),
      factory as unknown as MailTransporterFactory,
    );
    service.onModuleInit();

    const result = await service.sendTemplateEmail({
      template: EMAIL_TEMPLATES.TENANT_INVITATION,
      toEmail: 'bob@example.com',
      variables: {
        inviterName: 'Admin',
        tenantName: 'Tenant A',
        roles: [{ name: 'Nhân viên kho', code: 'WAREHOUSE_STAFF' }],
        inviteLink: 'https://app.logix.vn/invite?token=inv-token',
      },
    });

    expect(result).toEqual({ delivered: false, errorCode: 'SMTP_SEND_FAILED' });
  });
});
