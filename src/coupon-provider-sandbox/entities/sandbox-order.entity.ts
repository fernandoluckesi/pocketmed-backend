import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/** [SANDBOX PROVIDER] An order from a client. (clientId, idempotencyKey) is unique. */
@Entity('sandbox_cp_orders')
@Index('UQ_sandbox_cp_orders_idem', ['clientId', 'idempotencyKey'], { unique: true })
@Index('IDX_sandbox_cp_orders_ref', ['clientId', 'externalReference'])
export class SandboxOrder {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  id: string;

  @Column({ type: 'varchar', length: 40 })
  clientId: string;

  @Column({ type: 'varchar', length: 100 })
  idempotencyKey: string;

  /** SHA-256 of the request body: same key + different body = 422. */
  @Column({ type: 'char', length: 64 })
  requestHash: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  externalReference: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  customerReference: string | null;

  @Column({ type: 'varchar', length: 60 })
  sku: string;

  @Column({ type: 'varchar', length: 20 })
  status: 'completed' | 'failed';

  @Column({ type: 'int' })
  amountCents: number;

  @CreateDateColumn()
  createdAt: Date;
}
