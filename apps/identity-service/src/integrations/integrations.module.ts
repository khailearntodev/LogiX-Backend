import { Global, Module } from '@nestjs/common';
import { NotificationEmailClient } from './notification-email.client.js';

@Global()
@Module({
  providers: [NotificationEmailClient],
  exports: [NotificationEmailClient],
})
export class IntegrationsModule {}
