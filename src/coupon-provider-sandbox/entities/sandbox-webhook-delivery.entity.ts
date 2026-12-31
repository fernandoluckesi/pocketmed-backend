import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/** [SANDBOX PROVIDER] Outgoing webhook with retry/backoff state. */
@Entity('sandbox_cp_webhook_deliveries')
@Index('IDX_sandbox_cp_deliveries_due', ['status', 'nextAttemptAt'])
export class SandboxWebhookDelivery {
  /** Event id (evt_…), sent as X-Sandbox-Event-Id. */
  @PrimaryColumn({ type: 'varchar', length: 40 })
  id: string;

  @Column({ type: 'varchar', length: 40 })
  clientId: string;

  @Column({ type: 'varchar', length: 40 })
  type: string;

  @Column({ type: 'json' })
  payload: Record<string, unknown>;

  @Column({ type: 'varchar', length: 20, default: 'pending' })
  status: 'pending' | 'delivered' | 'failed';

  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ type: 'datetime', nullable: true })
  nextAttemptAt: Date | null;

  @Column({ type: 'int', nullable: true })
  lastStatusCode: number | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  lastError: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @Column({ type: 'datetime', nullable: true })
  deliveredAt: Date | null;
}
