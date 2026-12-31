import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Patient } from './patient.entity';

export type RewardWalletStatus = 'active' | 'suspended';

/**
 * A patient's points balance. A cache of the ledger (points_transactions):
 * available = sum(approved), pending = sum(pending). Never edited directly —
 * only through RewardsService inside the same transaction as the ledger row.
 */
@Entity('reward_wallets')
export class RewardWallet {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36, unique: true })
  patientId: string;

  @OneToOne(() => Patient, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'patientId' })
  patient: Patient;

  @Column({ type: 'int', default: 0 })
  availablePoints: number;

  @Column({ type: 'int', default: 0 })
  pendingPoints: number;

  @Column({ type: 'int', default: 0 })
  lifetimeEarnedPoints: number;

  @Column({ type: 'int', default: 0 })
  lifetimeRedeemedPoints: number;

  @Column({ type: 'enum', enum: ['active', 'suspended'], default: 'active' })
  status: RewardWalletStatus;

  @Column({ type: 'varchar', length: 255, nullable: true })
  suspendedReason: string | null;

  /** Last evaluation; throttles POST /rewards/sync. */
  @Column({ type: 'datetime', nullable: true })
  lastEvaluatedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
