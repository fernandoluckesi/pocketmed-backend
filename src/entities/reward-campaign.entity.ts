import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type RewardCampaignStatus = 'draft' | 'active' | 'ended';

/** A period in which reward rules grant points, with its own global caps. */
@Entity('reward_campaigns')
export class RewardCampaign {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 60, unique: true })
  code: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'enum', enum: ['draft', 'active', 'ended'], default: 'draft' })
  status: RewardCampaignStatus;

  @Column({ type: 'datetime' })
  startsAt: Date;

  /** Null = no end date. */
  @Column({ type: 'datetime', nullable: true })
  endsAt: Date | null;

  /** Max points per day from `daily` rules. */
  @Column({ type: 'int', default: 10 })
  dailyRecurringCap: number;

  /** Max points per ISO week from `daily` + `weekly` rules. */
  @Column({ type: 'int', default: 100 })
  weeklyRecurringCap: number;

  @Column({ type: 'int', nullable: true })
  maxParticipants: number | null;

  @Column({ type: 'text', nullable: true })
  terms: string | null;

  @Column({ type: 'int', default: 1 })
  version: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
