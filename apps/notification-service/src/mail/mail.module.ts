import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  INTERNAL_SERVICE_AUTH_OPTIONS,
  InternalServiceGuard,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { InternalEmailController } from './internal-email.controller.js';
import { SmtpMailService } from './smtp-mail.service.js';

@Module({
  controllers: [InternalEmailController],
  providers: [
    SmtpMailService,
    InternalServiceGuard,
    {
      provide: INTERNAL_SERVICE_AUTH_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('INTERNAL_SERVICE_JWT_SECRET'),
        serviceName: ServiceId.NOTIFICATION_SERVICE,
      }),
    },
  ],
  exports: [SmtpMailService],
})
export class MailModule {}
