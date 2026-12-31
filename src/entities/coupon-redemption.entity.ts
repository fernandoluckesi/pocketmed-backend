import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Patient } from './patient.entity';

/**
 * processing → issued → redeemed | expired | cancelled
 * processing → failed (points refunded)
 */
export type CouponRedemptionStatus =
  | 'processing'
  | 'issued'
  | 'redeemed'
  | 'expired'
  | 'cancelled'
  | 'failed';

/**
 * Our record of a coupon bought with points. The source of truth for what the
 * patient sees; the provider is kept in sync via order lookups and webhooks.
 * Offer data is snapshotted so later catalog edits never rewrite history.
 */
@Entity('coupon_redemptions')
@Index('IDX_coupon_redemptions_patient_created', ['patientId', 'createdAt'])
@Index('IDX_coupon_redemptions_status_next', ['status', 'nextAttemptAt'])
export class CouponRedemption {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  patientId: string;

  @ManyToOne(() => Patient, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'patientId' })
  patient: Patient;

  @Column({ type: 'varchar', length: 36 })
  walletId: string;

  @Index('IDX_coupon_redemptions_offer')
  @Column({ type: 'varchar', length: 36 })
  offerId: string;

  @Column({ type: 'varchar', length: 60 })
  offerCode: string;

  @Column({ type: 'varchar', length: 120 })
  offerTitle: string;

  @Column({ type: 'varchar', length: 120 })
  partnerName: string;

  @Column({ type: 'int' })
  pointsCost: number;

  @Column({ type: 'int' })
  faceValueCents: number;

  @Column({ type: 'int', nullable: true })
  minPurchaseCents: number | null;

  @Column({ type: 'int', default: 0 })
  partnerFundedPercent: number;

  /** What Hispora pays if the coupon is used: face × (100 − partner%) / 100. */
  @Column({ type: 'int', default: 0 })
  hisporaCostCents: number;

  @Column({ type: 'varchar', length: 40 })
  provider: string;

  @Column({ type: 'varchar', length: 60 })
  providerSku: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  providerOrderId: string | null;

  @Index('IDX_coupon_redemptions_voucher')
  @Column({ type: 'varchar', length: 64, nullable: true })
  providerVoucherId: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  code: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  pin: string | null;

  @Column({
    type: 'enum',
    enum: ['processing', 'issued', 'redeemed', 'expired', 'cancelled', 'failed'],
    default: 'processing',
  })
  status: CouponRedemptionStatus;

  @Column({ type: 'varchar', length: 60, nullable: true })
  failureCode: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  failureMessage: string | null;

  /** Provider issue attempts (retries share one idempotency key: this row's id). */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ type: 'datetime', nullable: true })
  nextAttemptAt: Date | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  debitTransactionId: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  refundTransactionId: string | null;

  @Column({ type: 'datetime', nullable: true })
  issuedAt: Date | null;

  @Column({ type: 'datetime', nullable: true })
  expiresAt: Date | null;

  @Column({ type: 'datetime', nullable: true })
  redeemedAt: Date | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  redeemedMerchant: string | null;

  @Column({ type: 'datetime', nullable: true })
  cancelledAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
