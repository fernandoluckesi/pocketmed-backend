import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { HEALTH_ENTRY_METRICS } from '../../entities/health-entry.entity';

export const EXERCISE_ACTIVITIES = [
  'walking',
  'running',
  'cycling',
  'strength',
  'swimming',
  'hiit',
  'yoga',
  'pilates',
  'dance',
  'soccer',
  'hiking',
  'stretching',
  'other',
] as const;
export const EXERCISE_INTENSITIES = ['light', 'moderate', 'vigorous'] as const;

const DAY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export class HealthEntryDto {
  @ApiProperty({ description: 'Id gerado pelo app (idempotência do sync)' })
  @IsString()
  @MaxLength(64)
  clientId: string;

  @ApiProperty({ enum: HEALTH_ENTRY_METRICS })
  @IsIn(HEALTH_ENTRY_METRICS as unknown as string[])
  metric: (typeof HEALTH_ENTRY_METRICS)[number];

  // Upper bound covers the largest metric (water, ml); per-metric ranges are
  // enforced in the service.
  @ApiProperty()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000)
  value: number;

  @ApiProperty({ description: 'ISO 8601' })
  @IsDateString()
  measuredAt: string;

  @ApiPropertyOptional({ enum: EXERCISE_ACTIVITIES })
  @IsOptional()
  @IsIn(EXERCISE_ACTIVITIES as unknown as string[])
  activity?: string;

  @ApiPropertyOptional({ enum: EXERCISE_INTENSITIES })
  @IsOptional()
  @IsIn(EXERCISE_INTENSITIES as unknown as string[])
  intensity?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  kcal?: number;
}

export class SyncHealthEntriesDto {
  @ApiProperty({ type: [HealthEntryDto] })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => HealthEntryDto)
  entries: HealthEntryDto[];
}

export class HealthGoalsDto {
  @ApiProperty() @IsInt() @Min(500) @Max(50000) steps: number;
  @ApiProperty() @IsInt() @Min(250) @Max(6000) waterMl: number;
  @ApiProperty() @IsInt() @Min(180) @Max(720) sleepMinutes: number;
  @ApiProperty() @IsInt() @Min(5) @Max(300) exerciseMinutes: number;
}

export class HealthDayDto {
  @ApiProperty({ example: '2026-12-30' })
  @Matches(DAY_REGEX)
  date: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(32) source?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(200000) steps?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) @Max(500) distanceKm?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(20000) activeKcal?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1440) sleepMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(20) @Max(300) heartRateAvg?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(20) @Max(300) heartRateMin?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(20) @Max(300) heartRateMax?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(20) @Max(300) restingHeartRate?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1440) exerciseMinutes?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(1) @Max(500) weightKg?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(20000) waterMl?: number;
}

export class SyncHealthDaysDto {
  @ApiProperty({ type: [HealthDayDto] })
  @IsArray()
  @ArrayMaxSize(31)
  @ValidateNested({ each: true })
  @Type(() => HealthDayDto)
  days: HealthDayDto[];
}

export class RangeQueryDto {
  @ApiProperty({ description: 'ISO 8601 (instante inicial, inclusivo)' })
  @IsDateString()
  from: string;

  @ApiProperty({ description: 'ISO 8601 (instante final, exclusivo)' })
  @IsDateString()
  to: string;
}

export class DayRangeQueryDto {
  @ApiProperty({ example: '2026-12-24' }) @Matches(DAY_REGEX) from: string;
  @ApiProperty({ example: '2026-12-30' }) @Matches(DAY_REGEX) to: string;
}
