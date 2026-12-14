import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  verifyInternalServiceToken,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { NotificationEmailClient } from './notification-email.client.js';

const INTERNAL_SECRET = 'internal-service-jwt-secret-min-32-chars';

function createConfigService(overrides: Record<string, unknown> = {}): ConfigService {
  const values: Record<string, unknown> = {
    NOTIFICATION_SERVICE_URL: 'http://notification.example.test:3007/',
    INTERNAL_SERVICE_JWT_SECRET: INTERNAL_SECRET,
    NOTIFICATION_REQUEST_TIMEOUT_MS: 5000,
    ...overrides,
  };
  return {
    get: vi.fn((key: string) => values[key]),
    getOrThrow: vi.fn((key: string) => {
      const value = values[key];
      if (value === undefined) {
        throw new Error(`Missing config key: ${key}`);
      }
      return value;
    }),
  } as unknown as ConfigService;
}

describe('NotificationEmailClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends RESET_PASSWORD with verified internal JWT, ISO expiresAt, and masks secrets in logs', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        delivered: true,
        messageId: '<msg-reset@logix.vn>',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const client = new NotificationEmailClient(createConfigService());
    const tenantId = randomUUID();
    const expiresAt = new Date('2026-12-14T12:00:00.000Z');
    const resetLink = 'https://app.logix.vn/reset-password?token=raw-secret-tok';

    const ok = await client.sendResetPasswordEmail({
      tenantId,
      toEmail: 'alice@example.com',
      displayName: 'Alice',
      resetLink,
      expiresAt,
    });

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://notification.example.test:3007/api/v1/internal/emails/send');
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    const token = headers[INTERNAL_SERVICE_TOKEN_HEADER];
    expect(token).toBeTruthy();

    const claims = verifyInternalServiceToken(token, {
      secret: INTERNAL_SECRET,
      audience: ServiceId.NOTIFICATION_SERVICE,
      allowedIssuers: [ServiceId.IDENTITY_SERVICE],
    });
    expect(claims).toEqual({
      service: ServiceId.IDENTITY_SERVICE,
      audience: ServiceId.NOTIFICATION_SERVICE,
      tenantId,
    });

    expect(JSON.parse(init.body as string)).toEqual({
      template: 'RESET_PASSWORD',
      toEmail: 'alice@example.com',
      variables: {
        displayName: 'Alice',
        resetLink,
        expiresAt: '2026-12-14T12:00:00.000Z',
      },
    });

    const logs = JSON.stringify([...logSpy.mock.calls, ...errorSpy.mock.calls]);
    expect(logs).not.toContain('raw-secret-tok');
    expect(logs).not.toContain('alice@example.com');
  });

  it('sends TENANT_INVITATION and platform CONTACT_LEAD_REPLY payloads', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({
        delivered: true,
        messageId: '<msg-2@logix.vn>',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const client = new NotificationEmailClient(createConfigService());
    const tenantId = randomUUID();

    await expect(
      client.sendInvitationEmail({
        tenantId,
        toEmail: 'invitee@example.com',
        inviterName: 'Owner',
        tenantName: 'Tenant One',
        roles: [{ name: 'Điều phối', code: 'DISPATCHER' }],
        inviteLink: 'https://app.logix.vn/invite?token=inv-1',
        expiresAt: '2026-12-21T00:00:00.000Z',
      }),
    ).resolves.toBe(true);

    await expect(
      client.sendContactLeadReplyEmail({
        toEmail: 'lead@company.vn',
        recipientName: 'Trần B',
        companyName: 'Logistics Co',
        subject: 'Demo LogiX',
        message: 'Hẹn gặp anh lúc 14h.',
      }),
    ).resolves.toBe(true);

    const [, leadInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const leadToken = (leadInit.headers as Record<string, string>)[
      INTERNAL_SERVICE_TOKEN_HEADER
    ];
    const leadClaims = verifyInternalServiceToken(leadToken, {
      secret: INTERNAL_SECRET,
      audience: ServiceId.NOTIFICATION_SERVICE,
      allowedIssuers: [ServiceId.IDENTITY_SERVICE],
    });
    expect(leadClaims.tenantId).toBe('platform');
    expect(JSON.parse(leadInit.body as string)).toEqual({
      template: 'CONTACT_LEAD_REPLY',
      toEmail: 'lead@company.vn',
      variables: {
        recipientName: 'Trần B',
        companyName: 'Logistics Co',
        subject: 'Demo LogiX',
        message: 'Hẹn gặp anh lúc 14h.',
      },
    });
  });

  it('returns false on delivered=false, non-2xx HTTP status, invalid JSON, and network error', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const client = new NotificationEmailClient(createConfigService());
    const baseOpts = {
      toEmail: 'lead@company.vn',
      recipientName: 'Lead',
      companyName: 'Co',
      subject: 'Subj',
      message: 'Msg',
    };

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          delivered: false,
          errorCode: 'SMTP_NOT_CONFIGURED',
        }),
      }),
    );
    await expect(client.sendContactLeadReplyEmail(baseOpts)).resolves.toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      }),
    );
    await expect(client.sendContactLeadReplyEmail(baseOpts)).resolves.toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ ok: true }),
      }),
    );
    await expect(client.sendContactLeadReplyEmail(baseOpts)).resolves.toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );
    await expect(client.sendContactLeadReplyEmail(baseOpts)).resolves.toBe(false);
  });
});
