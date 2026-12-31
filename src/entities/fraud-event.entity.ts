import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type FraudSeverity = 'low' | 'medium' | 'high' | 'critical';
export type FraudEventStatus = 'open' | 'approved' | 'rejected';

/** A points grant flagged by the risk engine, waiting for (or after) human review. */
@Entity('fraud_events')
@Index('IDX_fraud_events_status_created', ['status', 'createdAt'])
@Index('IDX_fraud_events_patient', ['patientId'])
export class FraudEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  patientId: string;

  @Column({ type: 'varchar', length: 60 })
  eventType: string;

  @Column({ type: 'int' })
  riskScore: number;

  @Column({ type: 'enum', enum: ['low', 'medium', 'high', 'critical'] })
  severity: FraudSeverity;

  @Column({ type: 'enum', enum: ['open', 'approved', 'rejected'], default: 'open' })
  status: FraudEventStatus;

  /** Comma-separated signal codes that fired (e.g. VELOCITY_BURST,SHARED_CPF). */
  @Column({ type: 'varchar', length: 255 })
  ruleCode: string;

  @Column({ type: 'varchar', length: 255 })
  description: string;

  @Column({ type: 'varchar', length: 36, nullable: true })
  relatedTransactionId: string | null;

  /** Counts and dates only — never health content. */
  @Column({ type: 'json', nullable: true })
  metadataMinimized: Record<string, unknown> | null;

  @CreateDateColumn()
  createdAt: Date;

  @Column({ type: 'datetime', nullable: true })
  resolvedAt: Date | null;
}
