import { IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';

export class SandboxCreateOrderDto {
  @IsString()
  @Length(1, 60)
  sku: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1)
  quantity?: number;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  externalReference?: string;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  customerReference?: string;
}

export class SandboxMerchantRedeemDto {
  @IsString()
  @Length(4, 32)
  code: string;

  @IsString()
  @Length(4, 8)
  pin: string;

  @IsString()
  @Length(1, 60)
  merchantId: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  merchantName?: string;

  @IsInt()
  @Min(1)
  purchaseAmountCents: number;
}
