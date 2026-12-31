import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * A benefit the patient can buy with points (Hispora's catalog). Maps to one
 * product (SKU) at the coupon provider. Costs and stock are ours; the voucher
 * itself (code, validity) is issued by the provider at redemption time.
 */
@Entity('reward_offers')
export class RewardOffer {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 60, unique: true })
  code: string;

  @Column({ type: 'varchar', length: 120 })
  title: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 120 })
  partnerName: string;

  @Column({ type: 'varchar', length: 40, default: 'pharmacy' })
  category: string;

  @Column({ type: 'int' })
  pointsCost: number;

  /** Discount the patient gets, in cents (BRL). */
  @Column({ type: 'int' })
  faceValueCents: number;

  /** Minimum purchase at the partner, in cents (display; enforced by the provider). */
  @Column({ type: 'int', nullable: true })
  minPurchaseCents: number | null;

  /** Provider product id. */
  @Column({ type: 'varchar', length: 60 })
  providerSku: string;

  /** Share of the discount paid by the partner (0–100). Hispora pays the rest per used coupon. */
  @Column({ type: 'int', default: 0 })
  partnerFundedPercent: number;

  /** Our own stock ceiling (null = provider stock only). */
  @Column({ type: 'int', nullable: true })
  stockLimit: number | null;

  /** Coupons reserved/issued against stockLimit (released on failure/cancel). */
  @Column({ type: 'int', default: 0 })
  issuedCount: number;

  @Column({ type: 'int', default: 2 })
  maxPerUserPer30Days: number;

  /** Validity shown before redemption; the real expiry comes from the provider. */
  @Column({ type: 'int', default: 30 })
  validityDays: number;

  @Column({ type: 'text', nullable: true })
  terms: string | null;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @Column({ type: 'int', default: 0 })
  sortOrder: number;

  @Column({ type: 'datetime', nullable: true })
  startsAt: Date | null;

  @Column({ type: 'datetime', nullable: true })
  endsAt: Date | null;

  @Column({ type: 'int', default: 1 })
  version: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
