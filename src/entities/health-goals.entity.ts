import { Column, Entity, JoinColumn, OneToOne, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { Patient } from './patient.entity';

/** The patient's own daily goals (one row per patient). */
@Entity('health_goals')
export class HealthGoals {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  patientId: string;

  @OneToOne(() => Patient, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'patientId' })
  patient: Patient;

  @Column({ type: 'int' })
  steps: number;

  @Column({ type: 'int' })
  waterMl: number;

  @Column({ type: 'int' })
  sleepMinutes: number;

  @Column({ type: 'int' })
  exerciseMinutes: number;

  @UpdateDateColumn()
  updatedAt: Date;
}
