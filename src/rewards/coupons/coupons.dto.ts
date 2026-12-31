import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class UpdateOfferDto {
  @IsOptional() @IsString() @Length(3, 120) title?: string;
  @IsOptional() @IsString() @MaxLength(255) description?: string;
  @IsOptional() @IsInt() @Min(1) @Max(1_000_000) pointsCost?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) partnerFundedPercent?: number;
  @IsOptional() @IsInt() @Min(0) stockLimit?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) maxPerUserPer30Days?: number;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() sortOrder?: number;
  @IsOptional() @IsString() @MaxLength(4000) terms?: string;

  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;
}

export class RedemptionsQueryDto {
  @IsOptional()
  @IsIn(['processing', 'issued', 'redeemed', 'expired', 'cancelled', 'failed'])
  status?: string;

  @IsOptional() @IsUUID() patientId?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class ProviderLogsQueryDto {
  @IsOptional() @IsIn(['outbound', 'inbound']) direction?: string;
  @IsOptional() @IsIn(['true', 'false']) success?: string;
  @IsOptional() @IsUUID() redemptionId?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class CancelRedemptionDto {
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;
}
