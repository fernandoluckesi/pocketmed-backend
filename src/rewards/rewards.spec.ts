import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ManualAdjustmentDto, ReviewFraudEventDto } from './dto/rewards.dto';
import { buildSnapshot, EntryRow, isProfileComplete } from './rewards-eligibility.service';
import { scoreRisk, severityFor } from './rewards-risk.service';
import { computeStreak } from './rewards-streak';
import { addDays, dayKey, weekKey } from './rewards-time';
import { buildSummary, RewardsService } from './rewards.service';
import { RewardsAdminService } from './rewards-admin.service';
import { campaign, fakeDb, rule } from './rewards.fakes.testspec';

/**
 * Hispora Benefícios. Numbers in test names refer to the mandatory cases in
 * §16 of the product spec (hispora-documentacao-pontuacao-antifraude.md).
 */

const PATIENT = 'patient-1';
// Wed 30/12/2026 15:00 in Brasília.
const NOW = new Date('2026-12-30T18:00:00Z');

const patient = (over: Record<string, any> = {}) => ({
  type: 'patient',
  isShadow: 0,
  deletionRequestedAt: null,
  deletedAt: null,
  emailVerified: 1,
  name: 'Ana',
  birthDate: '1990-01-01',
  gender: 'female',
  phone: '11999999999',
  cpf: '12345678901',
  ...over,
});

const entry = (metric: string, createdAt: string, over: Partial<EntryRow> = {}): EntryRow => ({
  metric,
  value: 30,
  measuredAt: new Date(createdAt),
  createdAt: new Date(createdAt),
  ...over,
});

const snap = (over: Partial<Parameters<typeof buildSnapshot>[0]> = {}) =>
  buildSnapshot({
    patient: patient(),
    hasDependent: false,
    hasGoals: false,
    entries: [],
    enrolledAt: new Date('2026-12-01T12:00:00Z'),
    now: NOW,
    ...over,
  });

const codes = (s: ReturnType<typeof snap>) => s.events.map((e) => `${e.ruleCode}:${e.scope}`);

describe('rewards-time', () => {
  it('uses Brasília days (UTC−3)', () => {
    expect(dayKey(new Date('2026-12-30T02:59:00Z'))).toBe('2026-12-29');
    expect(dayKey(new Date('2026-12-30T03:00:00Z'))).toBe('2026-12-30');
  });

  it('uses ISO weeks starting on Monday', () => {
    expect(weekKey(new Date('2026-12-28T12:00:00Z'))).toBe('2026-W53'); // Monday
    expect(weekKey(new Date('2027-01-03T23:00:00Z'))).toBe('2026-W53'); // Sunday 20:00 BRT
    expect(weekKey(new Date('2027-01-04T12:00:00Z'))).toBe('2027-W01');
    expect(weekKey(new Date('2021-01-03T12:00:00Z'))).toBe('2020-W53');
  });
});

describe('eligibility', () => {
  it('grants one-time events from server state only', () => {
    const s = snap({ hasDependent: true, entries: [entry('waterMl', '2026-12-30T12:00:00Z')] });
    expect(codes(s)).toEqual(
      expect.arrayContaining([
        'email_verified:once',
        'profile_completed:once',
        'first_dependent:once',
        'first_health_record:waterMl',
      ]),
    );
  });

  it('requires an 11-digit CPF for a complete profile', () => {
    expect(isProfileComplete(patient({ cpf: '123' }))).toBe(false);
    expect(isProfileComplete(patient({ phone: '  ' }))).toBe(false);
    expect(isProfileComplete(patient())).toBe(true);
  });

  it('shadow, non-patient and pending-deletion accounts get nothing', () => {
    expect(snap({ patient: patient({ isShadow: 1 }) }).events).toEqual([]);
    expect(snap({ patient: patient({ type: 'doctor' }) }).events).toEqual([]);
    expect(snap({ patient: patient({ deletionRequestedAt: new Date() }) }).events).toEqual([]);
  });

  it('recurring rules need a verified e-mail', () => {
    const s = snap({
      patient: patient({ emailVerified: 0 }),
      entries: [entry('waterMl', '2026-12-30T12:00:00Z')],
    });
    expect(codes(s)).not.toContain('hydration_day:2026-12-30');
  });

  it('5/6. many entries on a day (edits, re-creations) yield one daily event keyed by day', () => {
    const s = snap({
      entries: [
        entry('waterMl', '2026-12-30T12:00:00Z'),
        entry('waterMl', '2026-12-30T13:00:00Z'),
        entry('waterMl', '2026-12-30T14:00:00Z'),
      ],
    });
    expect(codes(s).filter((c) => c.startsWith('hydration_day'))).toEqual([
      'hydration_day:2026-12-30',
    ]);
  });

  it('dates come from server createdAt, not the measuredAt sent by the app', () => {
    const s = snap({
      entries: [
        entry('waterMl', '2026-12-30T12:00:00Z', { measuredAt: new Date('2026-12-20T12:00:00Z') }),
      ],
    });
    expect(codes(s)).toContain('hydration_day:2026-12-30');
    expect(codes(s)).not.toContain('hydration_day:2026-12-20');
  });

  it('activity needs at least 10 minutes in the day', () => {
    const short = snap({
      entries: [entry('exerciseMinutes', '2026-12-30T12:00:00Z', { value: 5 })],
    });
    const ok = snap({
      entries: [
        entry('exerciseMinutes', '2026-12-30T12:00:00Z', { value: 5 }),
        entry('exerciseMinutes', '2026-12-30T13:00:00Z', { value: 5 }),
      ],
    });
    expect(codes(short)).not.toContain('activity_day:2026-12-30');
    expect(codes(ok)).toContain('activity_day:2026-12-30');
  });

  it('weekly consistency needs 5 days in the same ISO week', () => {
    const days = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01'];
    const four = snap({
      entries: days.slice(0, 4).map((d) => entry('sleepMinutes', `${d}T12:00:00Z`)),
    });
    const five = snap({
      entries: days.map((d) => entry('sleepMinutes', `${d}T12:00:00Z`)),
      now: new Date('2027-01-01T18:00:00Z'),
    });
    expect(codes(four)).not.toContain('weekly_consistency:2026-W53');
    expect(codes(five)).toContain('weekly_consistency:2026-W53');
    expect(five.week).toEqual({ key: '2026-W53', daysLogged: 5 });
  });

  it('no retroactive recurring points before enrollment', () => {
    const s = snap({
      entries: [entry('waterMl', '2026-12-29T12:00:00Z'), entry('waterMl', '2026-12-30T12:00:00Z')],
      enrolledAt: new Date('2026-12-30T10:00:00Z'),
    });
    expect(codes(s)).toContain('hydration_day:2026-12-30');
    expect(codes(s)).not.toContain('hydration_day:2026-12-29');
  });

  it('organization challenge needs all four steps', () => {
    const entries = ['2026-12-28', '2026-12-29', '2026-12-30'].map((d) =>
      entry('waterMl', `${d}T12:00:00Z`),
    );
    expect(codes(snap({ entries }))).not.toContain('organization_challenge:once');
    expect(codes(snap({ entries, hasGoals: true }))).toContain('organization_challenge:once');
  });

  it('second-week challenge needs the first week, 7 days and 3 data types', () => {
    const days = ['22', '23', '24', '25', '26', '27', '28'].map((d) => `2026-12-${d}T12:00:00Z`);
    const water = days.map((d) => entry('waterMl', d));
    expect(codes(snap({ entries: water, hasGoals: true }))).not.toContain(
      'continuity_challenge:once',
    );
    const mixed = [...water, entry('sleepMinutes', days[0]), entry('weightKg', days[1])];
    expect(codes(snap({ entries: mixed, hasGoals: false }))).not.toContain(
      'continuity_challenge:once',
    );
    expect(codes(snap({ entries: mixed, hasGoals: true }))).toContain('continuity_challenge:once');
  });
});

describe('steps_day', () => {
  it('pays once per day with ≥ 6,000 steps, only after enrollment and not in the future', () => {
    const s = snap({
      stepDays: ['2026-12-20', '2026-12-29', '2026-12-30', '2027-01-05'],
      enrolledAt: new Date('2026-12-28T10:00:00Z'),
    });
    expect(codes(s).filter((c) => c.startsWith('steps_day'))).toEqual([
      'steps_day:2026-12-29',
      'steps_day:2026-12-30',
    ]);
  });

  it('a steps day also counts for Constância', () => {
    const s = snap({
      stepDays: ['2026-12-24', '2026-12-25', '2026-12-26'],
      entries: ['2026-12-27', '2026-12-28'].map((d) => entry('waterMl', `${d}T15:00:00Z`)),
      enrolledAt: new Date('2026-12-24T10:00:00Z'),
    });
    expect(codes(s)).toContain('health_streak:c1:week');
  });
});

describe('constância (streak ladder)', () => {
  const range = (from: string, n: number, step = 1) =>
    Array.from({ length: n }, (_, k) => addDays(from, k * step));

  it('pays 5 for 5 days in the first week, then starts the month window next day', () => {
    const s = computeStreak(range('2027-01-01', 5), '2027-01-01', '2027-01-06');
    expect(s.achievements.map((a) => [a.level.key, a.units, a.day])).toEqual([
      ['week', 5, '2027-01-05'],
    ]);
    expect(s.current.level.key).toBe('month');
    expect(s.current.windowStart).toBe('2027-01-06');
    expect(s.current.windowEnd).toBe('2027-02-04');
  });

  it('missing a goal retries the same level in the next window', () => {
    // 4 days in week 1 (miss), 5 days in week 2.
    const days = [...range('2027-01-01', 4), ...range('2027-01-08', 5)];
    const s = computeStreak(days, '2027-01-01', '2027-01-20');
    expect(s.achievements).toHaveLength(1);
    expect(s.achievements[0].day).toBe('2027-01-12');
    expect(s.current.level.key).toBe('month');
  });

  it('climbs week → month → semester → year and doubles in the next cycle', () => {
    const days = range('2027-01-01', 800);
    const s = computeStreak(days, '2027-01-01', addDays('2027-01-01', 799));
    const units = s.achievements.map((a) => `${a.cycle}:${a.level.key}:${a.units}`);
    expect(units.slice(0, 6)).toEqual([
      '1:week:5',
      '1:month:20',
      '1:semester:120',
      '1:year:240',
      '2:week:10',
      '2:month:40',
    ]);
  });

  it('ignores days before enrollment and in the future', () => {
    const s = computeStreak(range('2026-12-20', 10), '2026-12-28', '2026-12-29');
    expect(s.current.progress).toBe(2);
    expect(s.achievements).toHaveLength(0);
  });

  it('becomes a health_streak event with idempotent scope and units', () => {
    const entries = range('2026-12-24', 5).map((d) => entry('waterMl', `${d}T15:00:00Z`));
    const s = snap({ entries, enrolledAt: new Date('2026-12-24T10:00:00Z') });
    const ev = s.events.find((e) => e.ruleCode === 'health_streak');
    expect(ev).toMatchObject({ scope: 'c1:week', units: 5, periodDay: '2026-12-28' });
  });
});

describe('risk', () => {
  const base = {
    entries: [],
    now: NOW,
    accountsWithSameCpf: 0,
    accountsWithSamePhone: 0,
    recentRejections: 0,
  };

  it('clean activity scores 0', () => {
    expect(scoreRisk(base).score).toBe(0);
  });

  it('bursts of entries are flagged', () => {
    const burst = Array.from({ length: 45 }, () => entry('waterMl', '2026-12-30T17:55:00Z'));
    const r = scoreRisk({ ...base, entries: burst });
    expect(r.signals).toContain('VELOCITY_BURST');
    expect(r.score).toBeGreaterThanOrEqual(30);
  });

  it('19. a shared phone alone (families) never changes anything', () => {
    expect(scoreRisk({ ...base, accountsWithSamePhone: 10 }).score).toBe(0);
  });

  it('maps score bands to severities', () => {
    expect(severityFor(29)).toBe('low');
    expect(severityFor(30)).toBe('medium');
    expect(severityFor(60)).toBe('high');
    expect(severityFor(80)).toBe('critical');
  });
});

describe('RewardsService (in-memory ledger)', () => {
  let db: ReturnType<typeof fakeDb>;
  let eligibility: { snapshot: jest.Mock };
  let risk: { assess: jest.Mock };
  let service: RewardsService;

  const events = (
    ...list: { ruleCode: string; scope: string; periodDay?: string; periodWeek?: string }[]
  ) =>
    list.map((e) => ({
      sourceEntityType: null,
      sourceEntityId: null,
      description: e.ruleCode,
      periodDay: e.periodDay ?? null,
      periodWeek: e.periodWeek ?? null,
      ...e,
    }));

  const setEvents = (list: ReturnType<typeof events>) =>
    eligibility.snapshot.mockResolvedValue({
      snapshot: {
        participant: true,
        emailVerified: true,
        events: list,
        week: { key: '2026-W53', daysLogged: 0 },
        organizationSteps: [],
        continuitySteps: [],
        streak: computeStreak([], '2026-12-28', '2026-12-31'),
        recordedCategories: [],
      },
      entries: [],
    });

  beforeEach(async () => {
    db = fakeDb();
    eligibility = { snapshot: jest.fn() };
    risk = { assess: jest.fn().mockResolvedValue({ score: 0, signals: [], metadata: {} }) };
    service = new RewardsService(
      db.dataSource,
      eligibility as any,
      risk as any,
      db.wallets as any,
      db.transactions as any,
      db.rules as any,
      db.campaigns as any,
      db.offers as any,
    );
    await db.campaigns.save(campaign());
    for (const r of [
      rule({
        code: 'email_verified',
        kind: 'one_time',
        points: 10,
        maxPerDay: null,
        maxPerWeek: null,
        maxPerCampaign: 1,
      }),
      rule({ code: 'hydration_day' }),
      rule({ code: 'activity_day' }),
      rule({
        code: 'weekly_consistency',
        kind: 'weekly',
        points: 10,
        maxPerDay: null,
        maxPerWeek: 1,
      }),
    ]) {
      await db.rules.save(r);
    }
  });

  const wallet = () => db.wallets.rows[0];

  it('grants and updates the wallet', async () => {
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows).toHaveLength(1);
    expect(wallet()).toMatchObject({
      availablePoints: 10,
      lifetimeEarnedPoints: 10,
      pendingPoints: 0,
    });
  });

  it('1. repeating the sync never grants twice', async () => {
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    await service.sync(PATIENT, new Date(NOW.getTime() + 60_000));
    expect(db.transactions.rows).toHaveLength(1);
    expect(wallet().availablePoints).toBe(10);
  });

  it('2. a concurrent duplicate (unique key) is swallowed and counted once', async () => {
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    const w = await service.getOrCreateWallet(PATIENT);
    const ev = (await eligibility.snapshot()).snapshot.events[0];
    const r = (await db.rules.findOne({ where: { code: 'email_verified' } }))!;
    const key = service.idempotencyKey(PATIENT, ev, 'campaign-1');
    const riskOk = { score: 0, signals: [], metadata: {} };
    await service.grant(w.id, PATIENT, r, campaign(), ev, key, riskOk, NOW);
    // First barrier: the rule's own limit (1 per campaign) stops it.
    await expect(service.grant(w.id, PATIENT, r, campaign(), ev, key, riskOk, NOW)).resolves.toBe(
      false,
    );
    // Last barrier: even without that limit, the unique key rejects the row.
    r.maxPerCampaign = null;
    await expect(
      service.grant(w.id, PATIENT, r, campaign(), ev, key, riskOk, NOW),
    ).rejects.toMatchObject({
      code: 'ER_DUP_ENTRY',
    });
    expect(db.transactions.rows).toHaveLength(1);
    expect(db.wallets.rows[0].availablePoints).toBe(10);
  });

  it('sync within the cooldown does not re-evaluate', async () => {
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    await service.sync(PATIENT, new Date(NOW.getTime() + 5_000));
    expect(eligibility.snapshot).toHaveBeenCalledTimes(3); // evaluate + summary, then summary only
  });

  it('7. weekly per-rule limit (5 days) is enforced', async () => {
    const days = [
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ];
    setEvents(
      events(
        ...days.map((d) => ({
          ruleCode: 'hydration_day',
          scope: d,
          periodDay: d,
          periodWeek: '2026-W53',
        })),
      ),
    );
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows).toHaveLength(5);
    expect(wallet().availablePoints).toBe(10);
  });

  it('7. campaign daily cap applies to daily rules', async () => {
    const c = (await db.campaigns.findOne({ where: { code: 'hispora-beneficios' } }))!;
    c.dailyRecurringCap = 3;
    setEvents(
      events(
        {
          ruleCode: 'hydration_day',
          scope: '2026-12-30',
          periodDay: '2026-12-30',
          periodWeek: '2026-W53',
        },
        {
          ruleCode: 'activity_day',
          scope: '2026-12-30',
          periodDay: '2026-12-30',
          periodWeek: '2026-W53',
        },
      ),
    );
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows.map((t) => t.eventType)).toEqual(['hydration_day']);
  });

  it('7. campaign weekly cap covers daily + weekly rules', async () => {
    const c = (await db.campaigns.findOne({ where: { code: 'hispora-beneficios' } }))!;
    c.weeklyRecurringCap = 12;
    setEvents(
      events(
        {
          ruleCode: 'hydration_day',
          scope: '2026-12-29',
          periodDay: '2026-12-29',
          periodWeek: '2026-W53',
        },
        {
          ruleCode: 'hydration_day',
          scope: '2026-12-30',
          periodDay: '2026-12-30',
          periodWeek: '2026-W53',
        },
        {
          ruleCode: 'weekly_consistency',
          scope: '2026-W53',
          periodDay: '2026-12-30',
          periodWeek: '2026-W53',
        },
      ),
    );
    await service.sync(PATIENT, NOW);
    expect(wallet().availablePoints).toBe(4); // 2 + 2; the +10 would exceed 12
  });

  it('8. ended campaign grants nothing', async () => {
    (await db.campaigns.findOne({ where: { code: 'hispora-beneficios' } }))!.status = 'ended';
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows).toHaveLength(0);
  });

  it('9. disabled rule grants nothing', async () => {
    (await db.rules.findOne({ where: { code: 'email_verified' } }))!.enabled = false;
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows).toHaveLength(0);
  });

  it('suspended wallet grants nothing', async () => {
    const w = await service.getOrCreateWallet(PATIENT);
    w.status = 'suspended';
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows).toHaveLength(0);
  });

  it('10. risky grants stay pending (not spendable) and open a fraud event', async () => {
    risk.assess.mockResolvedValue({
      score: 40,
      signals: ['VELOCITY_BURST'],
      metadata: { entriesLast10Min: 45 },
    });
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows[0]).toMatchObject({ status: 'pending', riskScore: 40 });
    expect(wallet()).toMatchObject({ availablePoints: 0, pendingPoints: 10 });
    expect(db.fraudEvents.rows[0]).toMatchObject({
      severity: 'medium',
      status: 'open',
      ruleCode: 'VELOCITY_BURST',
    });
  });

  it('rules with requiresReview always go to review', async () => {
    (await db.rules.findOne({ where: { code: 'email_verified' } }))!.requiresReview = true;
    setEvents(events({ ruleCode: 'email_verified', scope: 'once' }));
    await service.sync(PATIENT, NOW);
    expect(db.transactions.rows[0].status).toBe('pending');
    expect(db.fraudEvents.rows[0].ruleCode).toBe('RULE_REQUIRES_REVIEW');
  });

  it('idempotency key never depends on a record id', () => {
    const [ev] = events({ ruleCode: 'hydration_day', scope: '2026-12-30' });
    expect(service.idempotencyKey(PATIENT, ev, 'c1')).toBe('patient-1:hydration_day:2026-12-30');
    const [org] = events({ ruleCode: 'organization_challenge', scope: 'once' });
    expect(service.idempotencyKey(PATIENT, org, 'c1')).toBe('patient-1:organization_challenge:c1');
  });
});

describe('buildSummary', () => {
  it('maps ledger rows to rule statuses and week progress', () => {
    const rules = new Map(
      [
        rule({ code: 'email_verified', kind: 'one_time', points: 10 }),
        rule({ code: 'hydration_day' }),
        rule({
          code: 'weekly_consistency',
          kind: 'weekly',
          points: 10,
          name: 'Semana consistente',
        }),
      ].map((r) => [r.code, r]),
    );
    const summary = buildSummary({
      wallet: {
        availablePoints: 12,
        pendingPoints: 0,
        lifetimeEarnedPoints: 12,
        status: 'active',
      } as any,
      rules,
      campaign: { dailyRecurringCap: 10, weeklyRecurringCap: 40, endsAt: null },
      snapshot: snap({ entries: [entry('waterMl', '2026-12-30T12:00:00Z')] }),
      txs: [
        {
          eventType: 'email_verified',
          status: 'approved',
          periodDay: null,
          periodWeek: null,
          sourceEntityId: null,
        },
        {
          eventType: 'hydration_day',
          status: 'pending',
          periodDay: '2026-12-30',
          periodWeek: '2026-W53',
          sourceEntityId: null,
        },
      ],
      now: NOW,
    });
    expect(summary.rules.find((r) => r.code === 'email_verified')?.status).toBe('approved');
    expect(summary.rules.find((r) => r.code === 'hydration_day')?.status).toBe('pending');
    expect(summary.week).toMatchObject({
      daysLogged: 1,
      daysTarget: 5,
      bonusPoints: 10,
      completed: false,
    });
    expect(summary.limits).toEqual({ dailyPoints: 10, weeklyPoints: 40, campaignEndsAt: null });
    expect(summary.challenges[0]).toMatchObject({
      code: 'weekly_consistency',
      progress: 1,
      status: 'in_progress',
    });
  });

  it('inactive campaign hides rules and challenges', () => {
    const summary = buildSummary({
      wallet: {
        availablePoints: 0,
        pendingPoints: 0,
        lifetimeEarnedPoints: 0,
        status: 'active',
      } as any,
      rules: new Map([['hydration_day', rule()]]),
      campaign: null,
      snapshot: snap(),
      txs: [],
      now: NOW,
    });
    expect(summary.rules).toEqual([]);
    expect(summary.challenges).toEqual([]);
    expect(summary.limits).toBeNull();
  });
});

describe('RewardsAdminService', () => {
  let db: ReturnType<typeof fakeDb>;
  let audit: { record: jest.Mock };
  let admin: RewardsAdminService;
  let rewards: RewardsService;

  beforeEach(async () => {
    db = fakeDb();
    audit = { record: jest.fn() };
    rewards = new RewardsService(
      db.dataSource,
      {} as any,
      {} as any,
      db.wallets as any,
      db.transactions as any,
      db.rules as any,
      db.campaigns as any,
      db.offers as any,
    );
    admin = new RewardsAdminService(
      db.dataSource,
      audit as any,
      rewards,
      db.rules as any,
      db.campaigns as any,
      db.transactions as any,
      db.fraudEvents as any,
      db.fraudReviews as any,
    );
  });

  const pendingGrant = async (points = 10) => {
    const w = await rewards.getOrCreateWallet(PATIENT);
    w.pendingPoints = points;
    const tx = await db.transactions.save({
      patientId: PATIENT,
      walletId: w.id,
      type: 'credit',
      status: 'pending',
      points,
      eventType: 'email_verified',
      idempotencyKey: `${PATIENT}:email_verified:once`,
      description: 'E-mail validado',
    } as any);
    const ev = await db.fraudEvents.save({
      patientId: PATIENT,
      eventType: 'email_verified',
      riskScore: 40,
      severity: 'medium',
      status: 'open',
      ruleCode: 'VELOCITY_BURST',
      description: 'x',
      relatedTransactionId: tx.id,
    } as any);
    return { w, tx, ev };
  };

  it('approve moves pending → available, records the review and audits it', async () => {
    const { w, tx, ev } = await pendingGrant();
    await admin.reviewFraudEvent(
      ev.id,
      { decision: 'approve', reason: 'Uso legítimo verificado' },
      'op-1',
    );
    expect(w).toMatchObject({ pendingPoints: 0, availablePoints: 10, lifetimeEarnedPoints: 10 });
    expect(tx.status).toBe('approved');
    expect(db.fraudReviews.rows[0]).toMatchObject({ reviewerUserId: 'op-1', decision: 'approve' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'Uso legítimo verificado' }),
    );
  });

  it('reject drops the pending points', async () => {
    const { w, tx, ev } = await pendingGrant();
    await admin.reviewFraudEvent(
      ev.id,
      { decision: 'reject', reason: 'Automação confirmada' },
      'op-1',
    );
    expect(w).toMatchObject({ pendingPoints: 0, availablePoints: 0 });
    expect(tx.status).toBe('rejected');
  });

  it('a decided event cannot be decided again', async () => {
    const { ev } = await pendingGrant();
    await admin.reviewFraudEvent(
      ev.id,
      { decision: 'reject', reason: 'Automação confirmada' },
      'op-1',
    );
    await expect(
      admin.reviewFraudEvent(
        ev.id,
        { decision: 'approve', reason: 'Mudei de ideia agora' },
        'op-1',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('11/12. reversal adds a linked negative row and keeps wallet = ledger', async () => {
    const w = await rewards.getOrCreateWallet(PATIENT);
    w.availablePoints = 10;
    w.lifetimeEarnedPoints = 10;
    const tx = await db.transactions.save({
      patientId: PATIENT,
      walletId: w.id,
      type: 'credit',
      status: 'approved',
      points: 10,
      eventType: 'email_verified',
      idempotencyKey: 'k1',
      description: 'E-mail validado',
    } as any);
    await admin.reverseTransaction(tx.id, { reason: 'Concedido por engano' }, 'op-1');
    const reversal = db.transactions.rows.find((t) => t.type === 'reversal')!;
    expect(reversal).toMatchObject({
      points: -10,
      status: 'approved',
      reversalOfTransactionId: tx.id,
      actorId: 'op-1',
    });
    expect(tx.status).toBe('reversed');
    const ledger = db.transactions.rows
      .filter((t) => t.status === 'approved' || t.status === 'reversed')
      .reduce((s, t) => s + t.points, 0);
    expect(w.availablePoints).toBe(ledger);
    expect(w.availablePoints).toBe(0);
  });

  it('only approved credits can be reversed', async () => {
    const { tx } = await pendingGrant();
    await expect(
      admin.reverseTransaction(tx.id, { reason: 'Concedido por engano' }, 'op-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('manual adjustment is a ledger row with operator and reason', async () => {
    await admin.manualAdjustment(
      { patientId: PATIENT, points: 15, reason: 'Compensação por falha' },
      'op-1',
    );
    expect(db.transactions.rows[0]).toMatchObject({
      type: 'adjustment',
      points: 15,
      actorId: 'op-1',
    });
    expect(db.wallets.rows[0].availablePoints).toBe(15);
  });

  it('18. decisions require a justification of at least 10 characters', async () => {
    const short = plainToInstance(ReviewFraudEventDto, { decision: 'approve', reason: 'ok' });
    expect(await validate(short)).not.toHaveLength(0);
    const zero = plainToInstance(ManualAdjustmentDto, {
      patientId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      points: 0,
      reason: 'Motivo suficiente',
    });
    expect(await validate(zero)).not.toHaveLength(0);
  });
});
