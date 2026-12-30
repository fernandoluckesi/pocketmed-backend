import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Patient } from './patient.entity';
import { decimalToNumber } from './health-entry.entity';

/**
 * What the phone/watch measured on one day (Apple Saúde / Health Connect).
 * Manual entries live in health_entries and are never folded in here.
 */
@Entity('health_daily_metrics')
@Index('UQ_health_daily_metrics_patient_date', ['patientId', 'date'], { unique: true })
export class HealthDailyMetric {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 36 })
  patientId: string;

  @ManyToOne(() => Patient, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'patientId' })
  patient: Patient;

  /** Patient's local calendar day, YYYY-MM-DD. */
  @Column({ type: 'date' })
  date: string;

  @Column({ type: 'varchar', length: 32, nullable: true })
  source: string | null;

  @Column({ type: 'int', nullable: true }) steps: number | null;
  @Column({ type: 'decimal', precision: 8, scale: 2, nullable: true, transformer: decimalToNumber })
  distanceKm: number | null;
  @Column({ type: 'int', nullable: true }) activeKcal: number | null;
  @Column({ type: 'int', nullable: true }) sleepMinutes: number | null;
  @Column({ type: 'int', nullable: true }) heartRateAvg: number | null;
  @Column({ type: 'int', nullable: true }) heartRateMin: number | null;
  @Column({ type: 'int', nullable: true }) heartRateMax: number | null;
  @Column({ type: 'int', nullable: true }) restingHeartRate: number | null;
  @Column({ type: 'int', nullable: true }) exerciseMinutes: number | null;
  @Column({ type: 'decimal', precision: 5, scale: 1, nullable: true, transformer: decimalToNumber })
  weightKg: number | null;
  @Column({ type: 'int', nullable: true }) waterMl: number | null;

  @UpdateDateColumn()
  updatedAt: Date;
}
