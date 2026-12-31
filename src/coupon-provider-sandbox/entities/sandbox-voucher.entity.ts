import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

export type SandboxVoucherStatus = 'active' | 'redeemed' | 'expired' | 'cancelled';

/** [SANDBOX PROVIDER] A voucher (code + PIN) issued for an order. */
@Entity('sandbox_cp_vouchers')
@Index('IDX_sandbox_cp_vouchers_status_exp', ['status', 'expiresAt'])
export class SandboxVoucher {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  id: string;

  @Index('IDX_sandbox_cp_vouchers_order')
  @Column({ type: 'varchar', length: 40 })
  orderId: string;

  @Column({ type: 'varchar', length: 40 })
  clientId: string;

  @Column({ type: 'varchar', length: 60 })
  sku: string;

  @Column({ type: 'varchar', length: 32, unique: true })
  code: string;

  @Column({ type: 'varchar', length: 8 })
  pin: string;

  @Column({ type: 'int' })
  faceValueCents: number;

  @Column({ type: 'int', nullable: true })
  minPurchaseCents: number | null;

  @Column({ type: 'varchar', length: 20, default: 'active' })
  status: SandboxVoucherStatus;

  @Column({ type: 'datetime' })
  expiresAt: Date;

  @Column({ type: 'datetime', nullable: true })
  redeemedAt: Date | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  redeemedMerchantId: string | null;

  @Column({ type: 'int', nullable: true })
  purchaseAmountCents: number | null;

  @Column({ type: 'datetime', nullable: true })
  cancelledAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;
}
