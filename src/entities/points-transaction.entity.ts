import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type PointsTransactionType = 'credit' | 'debit' | 'expiration' | 'reversal' | 'adjustment';
export type PointsTransactionStatus = 'pending' | 'approved' | 'rejected' | 'reversed';

/**
 * Immutable points ledger. `points` and `type` are never changed after insert;
 * only status moves pending→approved|rejected or approved→reversed (the latter
 * always with a linked `reversal` row). Corrections are new rows.
 */
@Entity('points_transactions')
@Index('IDX_points_tx_patient_created', ['patientId', 'createdAt'])
@Index('IDX_points_tx_patient_day', ['patientId', 'periodDay'])
@Index('IDX_points_tx_patient_week', ['patientId', 'periodWeek'])
export class PointsTransaction {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  patientId: string;

  @Column({ type: 'varchar', length: 36 })
  walletId: string;

  @Column({ type: 'enum', enum: ['credit', 'debit', 'expiration', 'reversal', 'adjustment'] })
  type: PointsTransactionType;

  @Column({ type: 'enum', enum: ['pending', 'approved', 'rejected', 'reversed'] })
  status: PointsTransactionStatus;

  /** Signed: debits/reversals are negative. */
  @Column({ type: 'int' })
  points: number;

  @Index('IDX_points_tx_event')
  @Column({ type: 'varchar', length: 60 })
  eventType: string;

  @Column({ type: 'varchar', length: 40, nullable: true })
  sourceEntityType: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  sourceEntityId: string | null;

  @Index('IDX_points_tx_campaign')
  @Column({ type: 'varchar', length: 36, nullable: true })
  campaignId: string | null;

  @Column({ type: 'varchar', length: 191, unique: true })
  idempotencyKey: string;

  @Column({ type: 'int', nullable: true })
  ruleVersion: number | null;

  /** Rule kind at grant time — caps are computed from it. */
  @Column({ type: 'varchar', length: 12, nullable: true })
  ruleKind: string | null;

  /** Day (YYYY-MM-DD, Brasília) the event belongs to. */
  @Column({ type: 'char', length: 10, nullable: true })
  periodDay: string | null;

  /** ISO week (YYYY-Www, Brasília) the event belongs to. */
  @Column({ type: 'char', length: 8, nullable: true })
  periodWeek: string | null;

  @Column({ type: 'int', default: 0 })
  riskScore: number;

  @Column({ type: 'varchar', length: 20, default: 'clear' })
  riskStatus: string;

  @Column({ type: 'varchar', length: 255 })
  description: string;

  @Column({ type: 'json', nullable: true })
  metadata: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  reversalOfTransactionId: string | null;

  /** Backoffice operator for manual adjustments/reversals/reviews. */
  @Column({ type: 'varchar', length: 36, nullable: true })
  actorId: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @Column({ type: 'datetime', nullable: true })
  approvedAt: Date | null;
}
