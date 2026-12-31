import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * Every call to/from the coupon provider (outbound API calls and inbound
 * webhooks). Bodies are sanitized: voucher codes/PINs are masked and no
 * patient identifiers are sent or stored here.
 */
@Entity('coupon_provider_logs')
@Index('IDX_coupon_provider_logs_created', ['createdAt'])
@Index('IDX_coupon_provider_logs_redemption', ['redemptionId'])
export class CouponProviderLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 40 })
  provider: string;

  @Column({ type: 'varchar', length: 10 })
  direction: 'outbound' | 'inbound';

  @Column({ type: 'varchar', length: 8 })
  method: string;

  @Column({ type: 'varchar', length: 255 })
  path: string;

  /** null = no response (timeout / network error). */
  @Column({ type: 'int', nullable: true })
  statusCode: number | null;

  @Column({ type: 'int', default: 0 })
  durationMs: number;

  @Column({ type: 'boolean' })
  success: boolean;

  @Column({ type: 'varchar', length: 60, nullable: true })
  errorCode: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  idempotencyKey: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  redemptionId: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  providerRequestId: string | null;

  @Column({ type: 'json', nullable: true })
  requestBody: unknown;

  @Column({ type: 'json', nullable: true })
  responseBody: unknown;

  @CreateDateColumn()
  createdAt: Date;
}
