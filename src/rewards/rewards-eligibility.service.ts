import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { computeStreak, StreakState } from './rewards-streak';
import { dayKey, weekKey } from './rewards-time';

/** A grant the patient qualifies for, before caps/risk/idempotency. */
export interface EligibleEvent {
  ruleCode: string;
  /** Part of the idempotency key: `once`, a category, a day or a week. */
  scope: string;
  periodDay: string | null;
  periodWeek: string | null;
  sourceEntityType: string | null;
  sourceEntityId: string | null;
  description: string;
  /** Multiplier over the rule's base points (streak levels); default 1. */
  units?: number;
}

export interface OrganizationStep {
  key: 'profile' | 'goals' | 'first_record' | 'three_days';
  label: string;
  done: boolean;
}

export interface ChallengeStep {
  key: string;
  label: string;
  done: boolean;
}

export interface EligibilitySnapshot {
  /** False for shadow accounts, non-patients and accounts pending deletion. */
  participant: boolean;
  emailVerified: boolean;
  events: EligibleEvent[];
  week: { key: string; daysLogged: number };
  organizationSteps: OrganizationStep[];
  /** Second-week challenge: continuity after the first-week challenge. */
  continuitySteps: ChallengeStep[];
  /** Constância ladder (days with a manual record since enrollment). */
  streak: StreakState;
  /** Categories (metrics) that already have a first record. */
  recordedCategories: string[];
}

/** Manual health entries; device (Apple Saúde/Health Connect) data never counts. */
export interface EntryRow {
  metric: string;
  value: number;
  measuredAt: Date;
  createdAt: Date;
}

interface PatientRow {
  type: string;
  isShadow: number | boolean;
  deletionRequestedAt: Date | null;
  deletedAt: Date | null;
  emailVerified: number | boolean;
  name: string | null;
  birthDate: Date | string | null;
  gender: string | null;
  phone: string | null;
  cpf: string | null;
}

export const WEEKLY_DAYS_TARGET = 5;
export const ORGANIZATION_DAYS_TARGET = 3;
/** Second-week challenge: distinct days with a record and distinct data types. */
export const CONTINUITY_DAYS_TARGET = 7;
export const CONTINUITY_CATEGORIES_TARGET = 3;
/** Minimum exercise minutes in a day for `activity_day`. */
export const ACTIVITY_MIN_MINUTES = 10;
/** Minimum device steps in a day for `steps_day` (fixed points; more steps earn nothing extra). */
export const STEPS_DAY_MIN = 6000;
/** Recurring rules look back this far (covers the current and previous ISO week). */
const RECURRING_LOOKBACK_DAYS = 14;

const CATEGORY_LABEL: Record<string, string> = {
  waterMl: 'água',
  sleepMinutes: 'sono',
  exerciseMinutes: 'exercício',
  weightKg: 'peso',
};

const filled = (v: unknown) =>
  typeof v === 'string' ? v.trim().length > 0 : v !== null && v !== undefined;

/** Name, birth date, gender, phone and an 11-digit CPF. */
export function isProfileComplete(
  p: Pick<PatientRow, 'name' | 'birthDate' | 'gender' | 'phone' | 'cpf'>,
): boolean {
  return (
    filled(p.name) &&
    filled(p.birthDate) &&
    filled(p.gender) &&
    filled(p.phone) &&
    typeof p.cpf === 'string' &&
    /^\d{11}$/.test(p.cpf)
  );
}

/**
 * Turns what the server already knows about a patient into the list of
 * reward events they qualify for. Pure reads; every date used for points is a
 * server timestamp (`createdAt`), never one sent by the app.
 */
@Injectable()
export class RewardsEligibilityService {
  constructor(private readonly dataSource: DataSource) {}

  /** Also returns the raw entries so the risk engine doesn't query them again. */
  async snapshot(
    patientId: string,
    enrolledAt: Date,
    now = new Date(),
  ): Promise<{ snapshot: EligibilitySnapshot; entries: EntryRow[] }> {
    const [patient]: PatientRow[] = await this.dataSource.query(
      `SELECT type, isShadow, deletionRequestedAt, deletedAt, emailVerified, name, birthDate, gender, phone, cpf
       FROM patients WHERE id = ?`,
      [patientId],
    );
    const [deps] = await this.dataSource.query(
      'SELECT COUNT(*) AS c FROM dependent_responsibles WHERE patientId = ?',
      [patientId],
    );
    const [goals] = await this.dataSource.query(
      'SELECT COUNT(*) AS c FROM health_goals WHERE patientId = ?',
      [patientId],
    );
    const entries: EntryRow[] = (
      await this.dataSource.query(
        `SELECT metric, value, measuredAt, createdAt FROM health_entries
         WHERE patientId = ? ORDER BY createdAt ASC`,
        [patientId],
      )
    ).map((r: any) => ({
      metric: r.metric,
      value: Number(r.value),
      measuredAt: new Date(r.measuredAt),
      createdAt: new Date(r.createdAt),
    }));

    const stepDays: string[] = (
      await this.dataSource.query(
        `SELECT DATE_FORMAT(date, '%Y-%m-%d') AS d FROM health_daily_metrics
         WHERE patientId = ? AND steps >= ?`,
        [patientId, STEPS_DAY_MIN],
      )
    ).map((r: { d: string }) => r.d);

    const snapshot = buildSnapshot({
      patient,
      hasDependent: Number(deps?.c ?? 0) > 0,
      hasGoals: Number(goals?.c ?? 0) > 0,
      entries,
      stepDays,
      enrolledAt,
      now,
    });
    return { snapshot, entries };
  }
}

/** Pure core of the eligibility rules (unit-tested without a database). */
export function buildSnapshot(input: {
  patient: PatientRow | undefined;
  hasDependent: boolean;
  hasGoals: boolean;
  entries: EntryRow[];
  /** Device days (YYYY-MM-DD, patient's local day) with ≥ STEPS_DAY_MIN steps. */
  stepDays?: string[];
  enrolledAt: Date;
  now: Date;
}): EligibilitySnapshot {
  const { patient, hasDependent, hasGoals, entries, enrolledAt, now } = input;
  const today = dayKey(now);
  // Never future days (device clocks/timezones can run ahead).
  const stepDays = [...new Set(input.stepDays ?? [])].filter((d) => d <= today).sort();
  const thisWeek = weekKey(now);
  const participant =
    !!patient &&
    patient.type === 'patient' &&
    !patient.isShadow &&
    !patient.deletionRequestedAt &&
    !patient.deletedAt;
  const emailVerified = !!patient?.emailVerified;

  const allDays = new Set(entries.map((e) => dayKey(e.createdAt)));
  const recordedCategories = [...new Set(entries.map((e) => e.metric))].filter(
    (m) => m in CATEGORY_LABEL,
  );
  const profileComplete = !!patient && isProfileComplete(patient);

  // Days in the current week with any manual entry (shown as progress even
  // before enrollment, but only post-enrollment days earn points).
  const daysThisWeek = new Set(
    entries.filter((e) => weekKey(e.createdAt) === thisWeek).map((e) => dayKey(e.createdAt)),
  );

  const organizationSteps: OrganizationStep[] = [
    { key: 'profile', label: 'Completar o perfil', done: profileComplete },
    { key: 'goals', label: 'Definir suas metas', done: hasGoals },
    { key: 'first_record', label: 'Fazer o primeiro registro de saúde', done: entries.length > 0 },
    {
      key: 'three_days',
      label: `Registrar em ${ORGANIZATION_DAYS_TARGET} dias diferentes`,
      done: allDays.size >= ORGANIZATION_DAYS_TARGET,
    },
  ];

  const continuitySteps: ChallengeStep[] = [
    {
      key: 'first_week',
      label: 'Concluir o desafio da primeira semana',
      done: organizationSteps.every((s) => s.done),
    },
    {
      key: 'seven_days',
      label: `Registrar em ${CONTINUITY_DAYS_TARGET} dias diferentes`,
      done: allDays.size >= CONTINUITY_DAYS_TARGET,
    },
    {
      key: 'three_types',
      label: `Registrar ${CONTINUITY_CATEGORIES_TARGET} tipos de dado (água, sono, exercício ou peso)`,
      done: recordedCategories.length >= CONTINUITY_CATEGORIES_TARGET,
    },
  ];

  const snapshot: EligibilitySnapshot = {
    participant,
    emailVerified,
    events: [],
    week: { key: thisWeek, daysLogged: daysThisWeek.size },
    organizationSteps,
    continuitySteps,
    // Constância counts a manual record or a day with enough steps.
    streak: computeStreak([...allDays, ...stepDays], dayKey(enrolledAt), today),
    recordedCategories,
  };
  if (!participant) return snapshot;

  const once = (ruleCode: string, description: string): EligibleEvent => ({
    ruleCode,
    scope: 'once',
    periodDay: null,
    periodWeek: null,
    sourceEntityType: null,
    sourceEntityId: null,
    description,
  });
  const events = snapshot.events;

  // ── One-time ────────────────────────────────────────────────────────────────
  if (emailVerified) events.push(once('email_verified', 'E-mail validado'));
  if (profileComplete) events.push(once('profile_completed', 'Perfil completo'));
  if (hasDependent) events.push(once('first_dependent', 'Primeiro dependente'));
  for (const metric of recordedCategories) {
    events.push({
      ...once('first_health_record', `Primeiro registro de ${CATEGORY_LABEL[metric]}`),
      scope: metric,
      sourceEntityType: 'health_category',
      sourceEntityId: metric,
    });
  }
  if (organizationSteps.every((s) => s.done)) {
    events.push(once('organization_challenge', 'Desafio de organização concluído'));
  }
  if (continuitySteps.every((s) => s.done)) {
    events.push(once('continuity_challenge', 'Desafio da segunda semana concluído'));
  }

  // ── Recurring: need a verified e-mail; only days since enrollment and inside
  //    the lookback window (no mass retroactive bonus on the first sync). ──────
  if (!emailVerified) return snapshot;
  const enrolledDay = dayKey(enrolledAt);
  const fromDay = dayKey(new Date(now.getTime() - RECURRING_LOOKBACK_DAYS * 86_400_000));
  const minDay = enrolledDay > fromDay ? enrolledDay : fromDay;
  const recent = entries.filter((e) => dayKey(e.createdAt) >= minDay);

  const byDay = new Map<string, EntryRow[]>();
  for (const e of recent) {
    const k = dayKey(e.createdAt);
    byDay.set(k, [...(byDay.get(k) ?? []), e]);
  }

  const daysPerWeek = new Map<string, Set<string>>();
  for (const [day, list] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const week = weekKey(list[0].createdAt);
    daysPerWeek.set(week, (daysPerWeek.get(week) ?? new Set()).add(day));

    if (list.some((e) => e.metric === 'waterMl')) {
      events.push({
        ruleCode: 'hydration_day',
        scope: day,
        periodDay: day,
        periodWeek: week,
        sourceEntityType: 'health_day',
        sourceEntityId: day,
        description: 'Água registrada no dia',
      });
    }
    const exerciseMinutes = list
      .filter((e) => e.metric === 'exerciseMinutes')
      .reduce((sum, e) => sum + e.value, 0);
    if (exerciseMinutes >= ACTIVITY_MIN_MINUTES) {
      events.push({
        ruleCode: 'activity_day',
        scope: day,
        periodDay: day,
        periodWeek: week,
        sourceEntityType: 'health_day',
        sourceEntityId: day,
        description: 'Atividade física registrada no dia',
      });
    }
  }

  for (const day of stepDays) {
    if (day < minDay) continue;
    events.push({
      ruleCode: 'steps_day',
      scope: day,
      periodDay: day,
      periodWeek: weekKey(new Date(`${day}T15:00:00Z`)), // noon in Brasília
      sourceEntityType: 'health_day',
      sourceEntityId: day,
      description: `${STEPS_DAY_MIN.toLocaleString('pt-BR')} passos no dia`,
    });
  }

  for (const a of snapshot.streak.achievements) {
    events.push({
      ruleCode: 'health_streak',
      scope: `c${a.cycle}:${a.level.key}`,
      periodDay: a.day,
      periodWeek: null,
      sourceEntityType: 'health_streak',
      sourceEntityId: `c${a.cycle}:${a.level.key}`,
      description: `Constância ${a.level.label.toLowerCase()} (ciclo ${a.cycle}): ${a.level.target} dias com registro`,
      units: a.units,
    });
  }

  for (const [week, days] of daysPerWeek) {
    if (days.size >= WEEKLY_DAYS_TARGET) {
      const sorted = [...days].sort();
      events.push({
        ruleCode: 'weekly_consistency',
        scope: week,
        // Belongs to the day the target was reached.
        periodDay: sorted[WEEKLY_DAYS_TARGET - 1],
        periodWeek: week,
        sourceEntityType: 'health_week',
        sourceEntityId: week,
        description: `Semana consistente (${WEEKLY_DAYS_TARGET} dias com registro)`,
      });
    }
  }

  return snapshot;
}
