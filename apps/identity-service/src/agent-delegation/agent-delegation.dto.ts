import { IsUUID } from 'class-validator';

export class IssueDelegatedTokenDto {
  @IsUUID()
  userId!: string;
}
