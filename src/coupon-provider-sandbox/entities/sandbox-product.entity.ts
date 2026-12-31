import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** [SANDBOX PROVIDER] A voucher product offered by the provider to its clients. */
@Entity('sandbox_cp_products')
export class SandboxProduct {
  @PrimaryColumn({ type: 'varchar', length: 60 })
  sku: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'varchar', length: 120 })
  merchantName: string;

  @Column({ type: 'int' })
  faceValueCents: number;

  @Column({ type: 'int', nullable: true })
  minPurchaseCents: number | null;

  @Column({ type: 'varchar', length: 3, default: 'BRL' })
  currency: string;

  @Column({ type: 'int' })
  stock: number;

  @Column({ type: 'int', default: 30 })
  validityDays: number;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @CreateDateColumn()
  createdAt: Date;
}
