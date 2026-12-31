import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/** one_time: once per account (or per category); daily: once per day; weekly: once per ISO week. */
export type RewardRuleKind = 'one_time' | 'daily' | 'weekly';

/**
 * How many points an action is worth and its limits. Editable from the
 * backoffice; `version` is bumped on every change and stamped on each
 * transaction so history stays explainable.
 */
@Entity('reward_rules')
export class RewardRule {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Event type evaluated by RewardsEligibilityService (e.g. `hydration_day`). */
  @Column({ type: 'varchar', length: 60, unique: true })
  code: string;

  @Column({ type: 'varchar', length: 36, nullable: true })
  campaignId: string | null;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;

  @Column({ type: 'enum', enum: ['one_time', 'daily', 'weekly'] })
  kind: RewardRuleKind;

  @Column({ type: 'int' })
  points: number;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @Column({ type: 'int', nullable: true })
  maxPerDay: number | null;

  @Column({ type: 'int', nullable: true })
  maxPerWeek: number | null;

  @Column({ type: 'int', nullable: true })
  maxPerCampaign: number | null;

  @Column({ type: 'int', nullable: true })
  cooldownSeconds: number | null;

  /** Every grant of this rule goes to manual review. */
  @Column({ type: 'boolean', default: false })
  requiresReview: boolean;

  @Column({ type: 'datetime', nullable: true })
  validFrom: Date | null;

  @Column({ type: 'datetime', nullable: true })
  validUntil: Date | null;

  @Column({ type: 'int', default: 1 })
  version: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
