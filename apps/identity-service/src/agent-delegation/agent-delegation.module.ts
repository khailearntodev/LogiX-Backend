import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  INTERNAL_SERVICE_AUTH_OPTIONS,
  InternalServiceGuard,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { AuthModule } from '../auth/auth.module.js';
import { IamModule } from '../iam/iam.module.js';
import { AgentDelegationController } from './agent-delegation.controller.js';
import { AgentDelegationService } from './agent-delegation.service.js';

@Module({
  imports: [AuthModule, IamModule],
  controllers: [AgentDelegationController],
  providers: [
    AgentDelegationService,
    InternalServiceGuard,
    {
      provide: INTERNAL_SERVICE_AUTH_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('INTERNAL_SERVICE_JWT_SECRET'),
        serviceName: ServiceId.IDENTITY_SERVICE,
      }),
    },
  ],
})
export class AgentDelegationModule {}
