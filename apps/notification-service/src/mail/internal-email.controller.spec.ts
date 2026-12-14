import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  INTERNAL_SERVICE_AUTH_OPTIONS,
  INTERNAL_SERVICE_TOKEN_HEADER,
  InternalServiceGuard,
  signInternalServiceToken,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { GlobalExceptionFilter } from '@logix/errors';
import { InternalEmailController } from './internal-email.controller.js';
import { SmtpMailService } from './smtp-mail.service.js';
import { EMAIL_TEMPLATES } from './templates/index.js';

const INTERNAL_SECRET = 'internal-service-jwt-secret-min-32-chars';

describe('InternalEmailController (HTTP & Internal Auth)', () => {
  let app: INestApplication;
  const mailService = {
    sendTemplateEmail: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ INTERNAL_SERVICE_JWT_SECRET: INTERNAL_SECRET })],
        }),
      ],
      controllers: [InternalEmailController],
      providers: [
        { provide: SmtpMailService, useValue: mailService },
        InternalServiceGuard,
        {
          provide: INTERNAL_SERVICE_AUTH_OPTIONS,
          inject: [ConfigService],
          useFactory: (config: ConfigService) => ({
            secret: config.getOrThrow<string>('INTERNAL_SERVICE_JWT_SECRET'),
            serviceName: ServiceId.NOTIFICATION_SERVICE,
          }),
        },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  function signCallerToken(
    overrides: Partial<{
      service: string;
      audience: string;
      tenantId: string;
    }> = {},
  ): string {
    return signInternalServiceToken({
      service: overrides.service ?? ServiceId.IDENTITY_SERVICE,
      audience: overrides.audience ?? ServiceId.NOTIFICATION_SERVICE,
      tenantId: overrides.tenantId ?? randomUUID(),
      secret: INTERNAL_SECRET,
      ttlSeconds: 60,
    });
  }

  it('enforces 401 on missing, invalid, wrong-audience, and disallowed-caller internal tokens', async () => {
    const validBody = {
      template: EMAIL_TEMPLATES.RESET_PASSWORD,
      toEmail: 'user@logix.test',
      variables: {
        displayName: 'User',
        resetLink: 'https://app.logix.vn/reset-password?token=abc',
      },
    };

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .send(validBody)
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, 'not-a-jwt')
      .send(validBody)
      .expect(401);

    const wrongAudienceToken = signCallerToken({
      audience: ServiceId.ORDER_SERVICE,
    });
    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, wrongAudienceToken)
      .send(validBody)
      .expect(401);

    const disallowedCallerToken = signCallerToken({
      service: ServiceId.AGENT_SERVICE,
    });
    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, disallowedCallerToken)
      .send(validBody)
      .expect(401);
  });

  it('rejects invalid template, invalid email, extra properties, and invalid template variables with 400', async () => {
    const token = signCallerToken();

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, token)
      .send({
        template: 'UNKNOWN_TEMPLATE',
        toEmail: 'user@logix.test',
        variables: {},
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, token)
      .send({
        template: EMAIL_TEMPLATES.RESET_PASSWORD,
        toEmail: 'not-an-email',
        variables: {
          displayName: 'User',
          resetLink: 'https://app.logix.vn/reset-password?token=abc',
        },
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, token)
      .send({
        template: EMAIL_TEMPLATES.RESET_PASSWORD,
        toEmail: 'user@logix.test',
        variables: {
          displayName: 'User',
          resetLink: 'javascript:alert(1)',
        },
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, token)
      .send({
        template: EMAIL_TEMPLATES.RESET_PASSWORD,
        toEmail: 'user@logix.test',
        variables: {
          displayName: 'User',
          resetLink: 'https://app.logix.vn/reset-password?token=abc',
        },
        unexpectedField: true,
      })
      .expect(400);

    expect(mailService.sendTemplateEmail).not.toHaveBeenCalled();
  });

  it('dispatches RESET_PASSWORD, TENANT_INVITATION, and platform CONTACT_LEAD_REPLY with 200', async () => {
    mailService.sendTemplateEmail.mockResolvedValue({
      delivered: true,
      messageId: '<ok@logix.vn>',
    });

    const tenantId = randomUUID();
    const tenantToken = signCallerToken({ tenantId });

    const resetRes = await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, tenantToken)
      .send({
        template: EMAIL_TEMPLATES.RESET_PASSWORD,
        toEmail: 'user@logix.test',
        variables: {
          displayName: 'User One',
          resetLink: 'https://app.logix.vn/reset-password?token=tok-1',
        },
      })
      .expect(200);

    expect(resetRes.body).toEqual({ delivered: true, messageId: '<ok@logix.vn>' });

    await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, tenantToken)
      .send({
        template: EMAIL_TEMPLATES.TENANT_INVITATION,
        toEmail: 'member@logix.test',
        variables: {
          inviterName: 'Owner',
          tenantName: 'LogiX Demo',
          roles: [{ name: 'Quản trị', code: 'ADMIN' }],
          inviteLink: 'https://app.logix.vn/invite?token=inv-1',
        },
      })
      .expect(200);

    const platformToken = signCallerToken({ tenantId: 'platform' });
    mailService.sendTemplateEmail.mockResolvedValueOnce({
      delivered: false,
      errorCode: 'SMTP_NOT_CONFIGURED',
    });

    const leadRes = await request(app.getHttpServer())
      .post('/api/v1/internal/emails/send')
      .set(INTERNAL_SERVICE_TOKEN_HEADER, platformToken)
      .send({
        template: EMAIL_TEMPLATES.CONTACT_LEAD_REPLY,
        toEmail: 'lead@company.vn',
        variables: {
          recipientName: 'Lead Name',
          companyName: 'Logistics Co',
          subject: 'Demo Confirmation',
          message: 'Chúng tôi sẽ liên hệ lúc 14h.',
        },
      })
      .expect(200);

    expect(leadRes.body).toEqual({
      delivered: false,
      errorCode: 'SMTP_NOT_CONFIGURED',
    });

    expect(mailService.sendTemplateEmail).toHaveBeenNthCalledWith(1, {
      template: EMAIL_TEMPLATES.RESET_PASSWORD,
      toEmail: 'user@logix.test',
      variables: {
        displayName: 'User One',
        resetLink: 'https://app.logix.vn/reset-password?token=tok-1',
      },
      callerService: ServiceId.IDENTITY_SERVICE,
      tenantId,
    });

    expect(mailService.sendTemplateEmail).toHaveBeenNthCalledWith(3, {
      template: EMAIL_TEMPLATES.CONTACT_LEAD_REPLY,
      toEmail: 'lead@company.vn',
      variables: {
        recipientName: 'Lead Name',
        companyName: 'Logistics Co',
        subject: 'Demo Confirmation',
        message: 'Chúng tôi sẽ liên hệ lúc 14h.',
      },
      callerService: ServiceId.IDENTITY_SERVICE,
      tenantId: 'platform',
    });
  });
});
