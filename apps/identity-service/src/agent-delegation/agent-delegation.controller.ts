import {
  Body,
  Controller,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  AllowInternalCallers,
  InternalCaller,
  InternalServiceGuard,
  type InternalServiceTokenClaims,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { isUUID } from 'class-validator';
import { IssueDelegatedTokenDto } from './agent-delegation.dto.js';
import { AgentDelegationService } from './agent-delegation.service.js';

@Controller('internal/agent-delegation')
@UseGuards(InternalServiceGuard)
@AllowInternalCallers(ServiceId.AGENT_SERVICE)
export class AgentDelegationController {
  constructor(private readonly delegation: AgentDelegationService) {}

  @Post('token')
  issueToken(
    @InternalCaller() caller: InternalServiceTokenClaims,
    @Body() dto: IssueDelegatedTokenDto,
  ) {
    if (!isUUID(caller.tenantId)) {
      throw new UnauthorizedException('Tổ chức không hợp lệ');
    }
    return this.delegation.issueShortLivedToken(caller.tenantId, dto.userId);
  }
}
