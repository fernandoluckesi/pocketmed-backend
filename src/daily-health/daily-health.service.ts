import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, IsNull, Not, Repository } from 'typeorm';
import { HealthEntry } from '../entities/health-entry.entity';
import { HealthGoals } from '../entities/health-goals.entity';
import { HealthDailyMetric } from '../entities/health-daily-metric.entity';
import { Appointment, AppointmentStatus } from '../entities/appointment.entity';
import { ExamSchedule, ExamScheduleStatus } from '../entities/exam-schedule.entity';
import {
  HealthDayDto,
  HealthEntryDto,
  HealthGoalsDto,
  SyncHealthDaysDto,
  SyncHealthEntriesDto,
} from './dto/daily-health.dto';

export const DEFAULT_HEALTH_GOALS = {
  steps: 6000,
  waterMl: 2000,
  sleepMinutes: 420,
  exerciseMinutes: 30,
};

/** Per-metric plausibility ranges (same as the app's form validation). */
const ENTRY_RANGES: Record<HealthEntry['metric'], [number, number]> = {
  waterMl: [50, 3000],
  weightKg: [2, 400],
  sleepMinutes: [30, 960],
  exerciseMinutes: [1, 600],
};

const MAX_ENTRY_RANGE_DAYS = 400;
const MAX_DAY_RANGE_DAYS = 400;
const MAX_COMMITMENT_RANGE_DAYS = 31;
/** A commitment can be confirmed from shortly before its time onwards. */
const ATTENDANCE_EARLY_MS = 60 * 60 * 1000;

export type CommitmentType = 'appointment' | 'exam';

export interface Commitment {
  type: CommitmentType;
  id: string;
  title: string;
  dateTime: string;
  attended: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class DailyHealthService {
  constructor(
    @InjectRepository(HealthEntry) private entries: Repository<HealthEntry>,
    @InjectRepository(HealthGoals) private goals: Repository<HealthGoals>,
    @InjectRepository(HealthDailyMetric) private days: Repository<HealthDailyMetric>,
    @InjectRepository(Appointment) private appointments: Repository<Appointment>,
    @InjectRepository(ExamSchedule) private examSchedules: Repository<ExamSchedule>,
  ) {}

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private parseRange(from: string, to: string, maxDays: number) {
    const start = new Date(from);
    const end = new Date(to);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Intervalo de datas inválido.');
    }
    if (end.getTime() - start.getTime() > maxDays * DAY_MS) {
      throw new BadRequestException(`O intervalo máximo é de ${maxDays} dias.`);
    }
    return { start, end };
  }

  private toEntryResponse(e: HealthEntry) {
    return {
      clientId: e.clientId,
      metric: e.metric,
      value: e.value,
      measuredAt: e.measuredAt.toISOString(),
      activity: e.activity ?? undefined,
      intensity: e.intensity ?? undefined,
      kcal: e.kcal ?? undefined,
    };
  }

  // ─── Manual entries ─────────────────────────────────────────────────────────

  async listEntries(patientId: string, from: string, to: string) {
    const { start, end } = this.parseRange(from, to, MAX_ENTRY_RANGE_DAYS);
    const rows = await this.entries.find({
      where: { patientId, measuredAt: Between(start, end) },
      order: { measuredAt: 'ASC' },
    });
    return rows.map((e) => this.toEntryResponse(e));
  }

  /**
   * Saves entries the app created offline. Idempotent: an entry whose
   * clientId is already stored for this patient is left as is.
   */
  async syncEntries(patientId: string, dto: SyncHealthEntriesDto) {
    for (const e of dto.entries) this.validateEntry(e);
    if (dto.entries.length === 0) return { saved: 0 };

    const clientIds = dto.entries.map((e) => e.clientId);
    const existing = await this.entries.find({
      where: { patientId, clientId: In(clientIds) },
      select: ['clientId'],
    });
    const known = new Set(existing.map((e) => e.clientId));
    const seen = new Set<string>();
    const toInsert = dto.entries
      .filter((e) => !known.has(e.clientId) && !seen.has(e.clientId) && seen.add(e.clientId))
      .map((e) =>
        this.entries.create({
          patientId,
          clientId: e.clientId,
          metric: e.metric,
          value: e.value,
          measuredAt: new Date(e.measuredAt),
          activity: e.metric === 'exerciseMinutes' ? (e.activity ?? null) : null,
          intensity: e.metric === 'exerciseMinutes' ? (e.intensity ?? null) : null,
          kcal: e.metric === 'exerciseMinutes' ? (e.kcal ?? null) : null,
        }),
      );
    if (toInsert.length) {
      // orIgnore: a concurrent sync of the same clientId must not 500.
      await this.entries
        .createQueryBuilder()
        .insert()
        .into(HealthEntry)
        .values(toInsert)
        .orIgnore()
        .execute();
    }
    return { saved: toInsert.length };
  }

  private validateEntry(e: HealthEntryDto) {
    const [min, max] = ENTRY_RANGES[e.metric];
    if (e.value < min || e.value > max) {
      throw new BadRequestException(`Valor fora do intervalo para ${e.metric} (${min}–${max}).`);
    }
    const at = new Date(e.measuredAt).getTime();
    if (at > Date.now() + DAY_MS) {
      throw new BadRequestException('A data do registro não pode estar no futuro.');
    }
  }

  /** Deleting an unknown clientId is a no-op (the app may retry a delete). */
  async deleteEntry(patientId: string, clientId: string) {
    await this.entries.delete({ patientId, clientId });
    return { deleted: true };
  }

  // ─── Goals ──────────────────────────────────────────────────────────────────

  async getGoals(patientId: string) {
    const row = await this.goals.findOne({ where: { patientId } });
    if (!row) return { ...DEFAULT_HEALTH_GOALS, isDefault: true };
    const { steps, waterMl, sleepMinutes, exerciseMinutes } = row;
    return { steps, waterMl, sleepMinutes, exerciseMinutes, isDefault: false };
  }

  async setGoals(patientId: string, dto: HealthGoalsDto) {
    await this.goals.save(this.goals.create({ patientId, ...dto }));
    return this.getGoals(patientId);
  }

  // ─── Device daily snapshots ─────────────────────────────────────────────────

  async listDays(patientId: string, from: string, to: string) {
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
    if (!(span >= 0) || span > MAX_DAY_RANGE_DAYS) {
      throw new BadRequestException('Intervalo de datas inválido.');
    }
    const rows = await this.days.find({
      where: { patientId, date: Between(from, to) },
      order: { date: 'ASC' },
    });
    return rows.map((d) => ({
      date: d.date,
      source: d.source,
      ...this.dayValues(d as unknown as HealthDayDto),
    }));
  }

  /** Upserts one snapshot per day; a later sync of the same day overwrites it. */
  async syncDays(patientId: string, dto: SyncHealthDaysDto) {
    if (dto.days.length === 0) return { saved: 0 };
    const dates = dto.days.map((d) => d.date);
    const existing = await this.days.find({ where: { patientId, date: In(dates) } });
    const byDate = new Map(existing.map((d) => [d.date, d]));
    const rows = dto.days.map((d) => {
      const base = byDate.get(d.date) ?? this.days.create({ patientId, date: d.date });
      return Object.assign(base, this.dayValues(d));
    });
    await this.days.save(rows);
    return { saved: rows.length };
  }

  private dayValues(d: HealthDayDto): Partial<HealthDailyMetric> {
    // Missing fields become NULL: the snapshot reflects exactly what the
    // device reported for that day.
    return {
      source: d.source ?? null,
      steps: d.steps ?? null,
      distanceKm: d.distanceKm ?? null,
      activeKcal: d.activeKcal ?? null,
      sleepMinutes: d.sleepMinutes ?? null,
      heartRateAvg: d.heartRateAvg ?? null,
      heartRateMin: d.heartRateMin ?? null,
      heartRateMax: d.heartRateMax ?? null,
      restingHeartRate: d.restingHeartRate ?? null,
      exerciseMinutes: d.exerciseMinutes ?? null,
      weightKg: d.weightKg ?? null,
      waterMl: d.waterMl ?? null,
    };
  }

  // ─── Commitments (appointments + exams) ─────────────────────────────────────

  /**
   * The patient's own appointments and exams in [from, to). Dependents'
   * commitments are not included: the score is about the user's own day.
   */
  async listCommitments(patientId: string, from: string, to: string): Promise<Commitment[]> {
    const { start, end } = this.parseRange(from, to, MAX_COMMITMENT_RANGE_DAYS);

    const [appointments, exams] = await Promise.all([
      this.appointments.find({
        where: {
          patientId,
          dependentId: IsNull(),
          dateTime: Between(start, end),
          status: Not(AppointmentStatus.REJECTED),
        },
        order: { dateTime: 'ASC' },
      }),
      this.examSchedules.find({
        where: {
          patientId,
          dependentId: IsNull(),
          scheduledDateTime: Between(start, end),
          status: Not(ExamScheduleStatus.CANCELLED),
        },
        relations: ['items', 'items.examCatalog'],
        order: { scheduledDateTime: 'ASC' },
      }),
    ]);

    const list: Commitment[] = [
      ...appointments.map((a) => ({
        type: 'appointment' as const,
        id: a.id,
        title: a.doctorSpecialty ? `Consulta · ${a.doctorSpecialty}` : 'Consulta',
        dateTime: a.dateTime.toISOString(),
        attended: this.appointmentAttended(a),
      })),
      ...exams.map((e) => ({
        type: 'exam' as const,
        id: e.id,
        title: this.examTitle(e),
        dateTime: (e.scheduledDateTime as Date).toISOString(),
        attended: !!e.patientAttendedAt,
      })),
    ];
    return list.sort((a, b) => a.dateTime.localeCompare(b.dateTime));
  }

  private appointmentAttended(a: Appointment) {
    return !!a.patientAttendedAt || a.isCompleted || a.status === AppointmentStatus.COMPLETED;
  }

  private examTitle(e: ExamSchedule) {
    const names = (e.items ?? [])
      .map((i) => i.examCatalog?.name ?? i.customExamName)
      .filter((n): n is string => !!n);
    if (names.length === 0) return 'Exame';
    return names.length === 1 ? `Exame · ${names[0]}` : `Exames · ${names[0]} +${names.length - 1}`;
  }

  /** The patient confirms (or un-confirms) they attended. */
  async setAttendance(
    patientId: string,
    type: CommitmentType,
    id: string,
    attended: boolean,
  ): Promise<Commitment> {
    if (type === 'appointment') {
      const a = await this.appointments.findOne({ where: { id } });
      if (!a) throw new NotFoundException('Consulta não encontrada.');
      if (a.patientId !== patientId || a.dependentId) {
        throw new ForbiddenException('Você não tem acesso a esta consulta.');
      }
      this.assertCanConfirm(a.dateTime, attended);
      a.patientAttendedAt = attended ? new Date() : null;
      await this.appointments.update(a.id, { patientAttendedAt: a.patientAttendedAt });
      return {
        type,
        id: a.id,
        title: a.doctorSpecialty ? `Consulta · ${a.doctorSpecialty}` : 'Consulta',
        dateTime: a.dateTime.toISOString(),
        attended: this.appointmentAttended(a),
      };
    }

    const e = await this.examSchedules.findOne({
      where: { id },
      relations: ['items', 'items.examCatalog'],
    });
    if (!e) throw new NotFoundException('Exame não encontrado.');
    if (e.patientId !== patientId || e.dependentId) {
      throw new ForbiddenException('Você não tem acesso a este exame.');
    }
    if (!e.scheduledDateTime) {
      throw new BadRequestException('Este exame ainda não tem data marcada.');
    }
    this.assertCanConfirm(e.scheduledDateTime, attended);
    e.patientAttendedAt = attended ? new Date() : null;
    await this.examSchedules.update(e.id, { patientAttendedAt: e.patientAttendedAt });
    return {
      type,
      id: e.id,
      title: this.examTitle(e),
      dateTime: e.scheduledDateTime.toISOString(),
      attended: !!e.patientAttendedAt,
    };
  }

  private assertCanConfirm(when: Date, attended: boolean) {
    if (attended && when.getTime() - ATTENDANCE_EARLY_MS > Date.now()) {
      throw new BadRequestException(
        'Só é possível confirmar presença a partir do horário marcado.',
      );
    }
  }
}
