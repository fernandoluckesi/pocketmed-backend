import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { FraudSeverity } from '../entities/fraud-event.entity';
import type { EntryRow } from './rewards-eligibility.service';
import { dayKey } from './rewards-time';

export interface RiskAssessment {
  score: number;
  signals: string[];
  /** Counts only — stored on fraud events, never health content. */
  metadata: Record<string, number>;
}

/** Score ≥ this sends a grant to review ("Em análise"). */
export const REVIEW_THRESHOLD = 30;

export const SIGNAL_WEIGHTS = {
  VELOCITY_BURST: 40,
  DAILY_VOLUME: 30,
  BACKDATED_BULK: 20,
  SHARED_CPF: 30,
  SHARED_PHONE: 15,
  RECENT_REJECTION: 30,
} as const;

const VELOCITY_WINDOW_MS = 10 * 60_000;
const VELOCITY_MAX = 40;
const DAILY_MAX = 60;
const BACKDATED_MS = 3 * 86_400_000;
const BACKDATED_MAX = 20;
const SHARED_PHONE_MAX = 3;

export function severityFor(score: number): FraudSeverity {
  if (score >= 80) return 'critical';
  if (score >= 60) return 'high';
  if (score >= REVIEW_THRESHOLD) return 'medium';
  return 'low';
}

/** Pure scoring over pre-fetched facts (unit-tested without a database). */
export function scoreRisk(input: {
  entries: EntryRow[];
  now: Date;
  accountsWithSameCpf: number;
  accountsWithSamePhone: number;
  recentRejections: number;
}): RiskAssessment {
  const { entries, now, accountsWithSameCpf, accountsWithSamePhone, recentRejections } = input;
  const today = dayKey(now);
  const lastWindow = entries.filter(
    (e) => now.getTime() - e.createdAt.getTime() <= VELOCITY_WINDOW_MS,
  ).length;
  const todayEntries = entries.filter((e) => dayKey(e.createdAt) === today);
  const backdatedToday = todayEntries.filter(
    (e) => e.createdAt.getTime() - e.measuredAt.getTime() > BACKDATED_MS,
  ).length;

  const signals: string[] = [];
  if (lastWindow > VELOCITY_MAX) signals.push('VELOCITY_BURST');
  if (todayEntries.length > DAILY_MAX) signals.push('DAILY_VOLUME');
  if (backdatedToday > BACKDATED_MAX) signals.push('BACKDATED_BULK');
  if (accountsWithSameCpf > 0) signals.push('SHARED_CPF');
  if (recentRejections > 0) signals.push('RECENT_REJECTION');
  // Families share phones: only weighs in when something else also fired.
  if (accountsWithSamePhone > SHARED_PHONE_MAX && signals.length > 0) signals.push('SHARED_PHONE');

  const score = Math.min(
    100,
    signals.reduce((sum, s) => sum + SIGNAL_WEIGHTS[s as keyof typeof SIGNAL_WEIGHTS], 0),
  );
  return {
    score,
    signals,
    metadata: {
      entriesLast10Min: lastWindow,
      entriesToday: todayEntries.length,
      backdatedToday,
      accountsWithSameCpf,
      accountsWithSamePhone,
      recentRejections,
    },
  };
}

/**
 * Rule-based risk score (0–100) for a patient's pending grants. IP and device
 * are deliberately not signals: families share both.
 */
@Injectable()
export class RewardsRiskService {
  constructor(private readonly dataSource: DataSource) {}

  async assess(patientId: string, entries: EntryRow[], now = new Date()): Promise<RiskAssessment> {
    const [patient] = await this.dataSource.query(
      'SELECT cpf, phoneNormalized FROM patients WHERE id = ?',
      [patientId],
    );
    let accountsWithSameCpf = 0;
    if (patient?.cpf) {
      const [r] = await this.dataSource.query(
        'SELECT COUNT(*) AS c FROM patients WHERE cpf = ? AND id <> ? AND deletedAt IS NULL AND isShadow = 0',
        [patient.cpf, patientId],
      );
      accountsWithSameCpf = Number(r?.c ?? 0);
    }
    let accountsWithSamePhone = 0;
    if (patient?.phoneNormalized) {
      const [r] = await this.dataSource.query(
        'SELECT COUNT(*) AS c FROM patients WHERE phoneNormalized = ? AND id <> ? AND deletedAt IS NULL AND isShadow = 0',
        [patient.phoneNormalized, patientId],
      );
      accountsWithSamePhone = Number(r?.c ?? 0);
    }
    const [rej] = await this.dataSource.query(
      `SELECT COUNT(*) AS c FROM fraud_events
       WHERE patientId = ? AND status = 'rejected' AND resolvedAt >= ?`,
      [patientId, new Date(now.getTime() - 30 * 86_400_000)],
    );
    return scoreRisk({
      entries,
      now,
      accountsWithSameCpf,
      accountsWithSamePhone,
      recentRejections: Number(rej?.c ?? 0),
    });
  }
}
