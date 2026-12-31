import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

/** Inbound provider webhooks. Unique providerEventId = each event is applied once. */
@Entity('coupon_webhook_events')
export class CouponWebhookEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 40 })
  provider: string;

  @Column({ type: 'varchar', length: 64, unique: true })
  providerEventId: string;

  @Column({ type: 'varchar', length: 40 })
  type: string;

  @Column({ type: 'varchar', length: 36, nullable: true })
  redemptionId: string | null;

  @Column({ type: 'varchar', length: 20, default: 'received' })
  status: 'received' | 'processed' | 'ignored' | 'error';

  @Column({ type: 'varchar', length: 255, nullable: true })
  processingError: string | null;

  @Column({ type: 'json', nullable: true })
  payload: unknown;

  @CreateDateColumn()
  receivedAt: Date;

  @Column({ type: 'datetime', nullable: true })
  processedAt: Date | null;
}
