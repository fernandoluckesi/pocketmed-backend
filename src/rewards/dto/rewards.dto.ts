import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  NotEquals,
  ValidateIf,
} from 'class-validator';

export class TransactionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

// ── Backoffice ────────────────────────────────────────────────────────────────

/** Mandatory justification for any administrative decision (spec §6.3, §12). */
class ReasonDto {
  @IsString()
  @MinLength(10, { message: 'Justificativa deve ter pelo menos 10 caracteres.' })
  @MaxLength(500)
  reason: string;
}

export class UpdateRuleDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  points?: number;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxPerDay?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxPerWeek?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxPerCampaign?: number | null;

  @IsOptional()
  @IsBoolean()
  requiresReview?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  validFrom?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  validUntil?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  description?: string;

  @IsString()
  @MinLength(10, { message: 'Justificativa deve ter pelo menos 10 caracteres.' })
  @MaxLength(500)
  reason: string;
}

export class UpdateCampaignDto {
  @IsOptional()
  @IsIn(['draft', 'active', 'ended'])
  status?: 'draft' | 'active' | 'ended';

  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  endsAt?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  dailyRecurringCap?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5000)
  weeklyRecurringCap?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  terms?: string;

  @IsString()
  @MinLength(10, { message: 'Justificativa deve ter pelo menos 10 caracteres.' })
  @MaxLength(500)
  reason: string;
}

export class AdminTransactionsQueryDto extends TransactionsQueryDto {
  @IsOptional()
  @IsUUID()
  patientId?: string;

  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'reversed'])
  status?: string;
}

export class FraudEventsQueryDto extends TransactionsQueryDto {
  @IsOptional()
  @IsIn(['open', 'approved', 'rejected'])
  status?: string;

  @IsOptional()
  @IsIn(['low', 'medium', 'high', 'critical'])
  severity?: string;
}

export class ReviewFraudEventDto extends ReasonDto {
  @IsIn(['approve', 'reject', 'keep_pending'])
  decision: 'approve' | 'reject' | 'keep_pending';
}

export class ReverseTransactionDto extends ReasonDto {}

export class ManualAdjustmentDto extends ReasonDto {
  @IsUUID()
  patientId: string;

  @IsInt()
  @Min(-1000)
  @Max(1000)
  @NotEquals(0)
  points: number;
}

export class UpdateWalletDto extends ReasonDto {
  @IsIn(['active', 'suspended'])
  status: 'active' | 'suspended';
}
