import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HealthEntry } from '../entities/health-entry.entity';
import { HealthGoals } from '../entities/health-goals.entity';
import { HealthDailyMetric } from '../entities/health-daily-metric.entity';
import { Appointment } from '../entities/appointment.entity';
import { ExamSchedule } from '../entities/exam-schedule.entity';
import { DailyHealthController } from './daily-health.controller';
import { DailyHealthService } from './daily-health.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      HealthEntry,
      HealthGoals,
      HealthDailyMetric,
      Appointment,
      ExamSchedule,
    ]),
  ],
  controllers: [DailyHealthController],
  providers: [DailyHealthService],
})
export class DailyHealthModule {}
