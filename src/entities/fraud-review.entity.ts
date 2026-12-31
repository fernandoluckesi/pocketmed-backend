import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type FraudReviewDecision = 'approve' | 'reject' | 'keep_pending';

/** A backoffice decision on a FraudEvent. Append-only. */
@Entity('fraud_reviews')
@Index('IDX_fraud_reviews_event', ['fraudEventId'])
export class FraudReview {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  fraudEventId: string;

  @Column({ type: 'varchar', length: 36 })
  reviewerUserId: string;

  @Column({ type: 'enum', enum: ['approve', 'reject', 'keep_pending'] })
  decision: FraudReviewDecision;

  @Column({ type: 'text' })
  reason: string;

  @CreateDateColumn()
  createdAt: Date;
}
