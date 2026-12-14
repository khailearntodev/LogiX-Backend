import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  AllowInternalCallers,
  InternalCaller,
  InternalServiceGuard,
  type InternalServiceTokenClaims,
} from '@logix/auth';
import { ServiceId } from '@logix/common';
import { SendInternalEmailDto } from './dto/send-internal-email.dto.js';
import { validateTemplateVariables } from './mail.schemas.js';
import type { SendEmailResult } from './mail.types.js';
import { SmtpMailService } from './smtp-mail.service.js';

@Controller('internal/emails')
@UseGuards(InternalServiceGuard)
@AllowInternalCallers(ServiceId.IDENTITY_SERVICE)
export class InternalEmailController {
  constructor(private readonly mailService: SmtpMailService) {}

  @Post('send')
  @HttpCode(HttpStatus.OK)
  sendEmail(
    @InternalCaller() caller: InternalServiceTokenClaims,
    @Body() dto: SendInternalEmailDto,
  ): Promise<SendEmailResult> {
    const variables = validateTemplateVariables(dto.template, dto.variables);
    return this.mailService.sendTemplateEmail({
      template: dto.template,
      toEmail: dto.toEmail,
      variables,
      callerService: caller.service,
      tenantId: caller.tenantId,
    });
  }
}
