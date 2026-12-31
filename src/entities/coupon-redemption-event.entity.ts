import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Append-only timeline of a coupon (who did what, when) for audit and support. */
@Entity('coupon_redemption_events')
@Index('IDX_coupon_events_redemption', ['redemptionId', 'createdAt'])
export class CouponRedemptionEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  redemptionId: string;

  /** requested, points_debited, issued, issue_retry, failed, refunded, redeemed, expired, cancelled… */
  @Column({ type: 'varchar', length: 40 })
  type: string;

  @Column({ type: 'varchar', length: 20 })
  actor: 'patient' | 'system' | 'provider' | 'backoffice';

  @Column({ type: 'varchar', length: 36, nullable: true })
  actorId: string | null;

  @Column({ type: 'varchar', length: 255 })
  message: string;

  @Column({ type: 'json', nullable: true })
  data: Record<string, unknown> | null;

  @CreateDateColumn()
  createdAt: Date;
}
