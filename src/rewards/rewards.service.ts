import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, LessThanOrEqual, Not, Repository } from 'typeorm';
import { FraudEvent } from '../entities/fraud-event.entity';
import { PointsTransaction } from '../entities/points-transaction.entity';
import { RewardCampaign } from '../entities/reward-campaign.entity';
import { RewardOffer } from '../entities/reward-offer.entity';
import { RewardRule } from '../entities/reward-rule.entity';
import { RewardWallet } from '../entities/reward-wallet.entity';
import {
  EligibilitySnapshot,
  EligibleEvent,
  RewardsEligibilityService,
  WEEKLY_DAYS_TARGET,
} from './rewards-eligibility.service';
import {
  REVIEW_THRESHOLD,
  RewardsRiskService,
  RiskAssessment,
  severityFor,
} from './rewards-risk.service';
import { STREAK_LEVELS, streakUnits } from './rewards-streak';
import { dayKey, weekKey } from './rewards-time';

/** 2027-01-05 → 05/01. */
const shortDay = (key: string) => `${key.slice(8, 10)}/${key.slice(5, 7)}`;

/** POST /rewards/sync re-evaluates at most this often per wallet. */
export const SYNC_COOLDOWN_MS = 30_000;
export const DEFAULT_CAMPAIGN_CODE = 'hispora-beneficios';
/** Challenges granted once per campaign (idempotency scoped by campaign id). */
const CAMPAIGN_SCOPED_RULES = new Set(['organization_challenge', 'continuity_challenge']);

/** Statuses that count towards caps and "already granted". */
const LIVE_STATUSES = ['pending', 'approved', 'reversed'] as const;

export type RuleStatus = 'available' | 'pending' | 'approved' | 'in_progress';

export interface RewardsSummary {
  wallet: {
    availablePoints: number;
    pendingPoints: number;
    lifetimeEarnedPoints: number;
    lifetimeRedeemedPoints: number;
    status: 'active' | 'suspended' | 'ineligible';
  };
  week: {
    key: string;
    daysLogged: number;
    daysTarget: number;
    bonusPoints: number;
    completed: boolean;
  };
  challenges: {
    code: string;
    title: string;
    description: string | null;
    progress: number;
    target: number;
    points: number;
    status: RuleStatus;
    steps?: { label: string; done: boolean }[];
  }[];
  /** Constância ladder: current level/window and the levels of this cycle. */
  streak: {
    cycle: number;
    level: string;
    levelLabel: string;
    progress: number;
    target: number;
    windowStart: string;
    windowEnd: string;
    points: number;
    levels: {
      key: string;
      label: string;
      target: number;
      windowDays: number;
      points: number;
      done: boolean;
    }[];
  } | null;
  rules: {
    code: string;
    title: string;
    description: string | null;
    points: number;
    kind: string;
    status: RuleStatus;
    progress?: number;
    target?: number;
    maxPerWeek?: number;
  }[];
  /** Program limits shown on the "Como funciona" screen (null = no campaign). */
  limits: { dailyPoints: number; weeklyPoints: number; campaignEndsAt: string | null } | null;
  /** Cheapest benefit not yet affordable (or the cheapest one, when all are). */
  nextOffer: { title: string; pointsCost: number; missingPoints: number } | null;
}

const isDuplicateKey = (err: any) =>
  err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062 || /duplicate/i.test(String(err?.message));

/**
 * Hispora Benefícios — wallet, ledger and grants. The app never says how many
 * points it deserves: it calls sync(), and the server evaluates its own data.
 */
@Injectable()
export class RewardsService {
  private readonly logger = new Logger(RewardsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly eligibility: RewardsEligibilityService,
    private readonly risk: RewardsRiskService,
    @InjectRepository(RewardWallet) private readonly wallets: Repository<RewardWallet>,
    @InjectRepository(PointsTransaction)
    private readonly transactions: Repository<PointsTransaction>,
    @InjectRepository(RewardRule) private readonly rules: Repository<RewardRule>,
    @InjectRepository(RewardCampaign) private readonly campaigns: Repository<RewardCampaign>,
    @InjectRepository(RewardOffer) private readonly offers: Repository<RewardOffer>,
  ) {}

  // ── Wallet ──────────────────────────────────────────────────────────────────

  async getOrCreateWallet(patientId: string): Promise<RewardWallet> {
    const existing = await this.wallets.findOne({ where: { patientId } });
    if (existing) return existing;
    // INSERT IGNORE: two first syncs racing create exactly one wallet.
    await this.wallets.createQueryBuilder().insert().values({ patientId }).orIgnore().execute();
    return this.wallets.findOneOrFail({ where: { patientId } });
  }

  /** The active campaign (status active and inside its period), if any. */
  async activeCampaign(now = new Date()): Promise<RewardCampaign | null> {
    const campaign = await this.campaigns.findOne({
      where: { code: DEFAULT_CAMPAIGN_CODE, status: 'active', startsAt: LessThanOrEqual(now) },
    });
    if (!campaign) return null;
    if (campaign.endsAt && campaign.endsAt.getTime() <= now.getTime()) return null;
    return campaign;
  }

  /** Enabled rules inside their validity window, by code. */
  async activeRules(now = new Date()): Promise<Map<string, RewardRule>> {
    const list = await this.rules.find({ where: { enabled: true } });
    return new Map(
      list
        .filter(
          (r) => (!r.validFrom || r.validFrom <= now) && (!r.validUntil || r.validUntil > now),
        )
        .map((r) => [r.code, r]),
    );
  }

  // ── Evaluation ──────────────────────────────────────────────────────────────

  /** Evaluates the patient's eligible events and grants the new ones. */
  async sync(patientId: string, now = new Date()): Promise<RewardsSummary> {
    const wallet = await this.getOrCreateWallet(patientId);
    const cooling =
      wallet.lastEvaluatedAt && now.getTime() - wallet.lastEvaluatedAt.getTime() < SYNC_COOLDOWN_MS;
    if (!cooling) {
      await this.evaluate(wallet, now);
      await this.wallets.update(wallet.id, { lastEvaluatedAt: now });
    }
    return this.summary(patientId, now);
  }

  private async evaluate(wallet: RewardWallet, now: Date): Promise<void> {
    if (wallet.status === 'suspended') return;
    const campaign = await this.activeCampaign(now);
    if (!campaign) return;
    const rules = await this.activeRules(now);
    const { snapshot, entries } = await this.eligibility.snapshot(
      wallet.patientId,
      wallet.createdAt,
      now,
    );
    if (!snapshot.participant) return;

    const candidates = snapshot.events
      .filter((e) => rules.has(e.ruleCode))
      .map((e) => ({ event: e, key: this.idempotencyKey(wallet.patientId, e, campaign.id) }));
    if (candidates.length === 0) return;

    const existing = await this.transactions.find({
      select: ['idempotencyKey'],
      where: { patientId: wallet.patientId, idempotencyKey: In(candidates.map((c) => c.key)) },
    });
    const done = new Set(existing.map((t) => t.idempotencyKey));
    const fresh = candidates.filter((c) => !done.has(c.key));
    if (fresh.length === 0) return;

    const risk = await this.risk.assess(wallet.patientId, entries, now);
    for (const { event, key } of fresh) {
      try {
        await this.grant(
          wallet.id,
          wallet.patientId,
          rules.get(event.ruleCode)!,
          campaign,
          event,
          key,
          risk,
          now,
        );
      } catch (err) {
        if (isDuplicateKey(err)) continue; // a concurrent sync got there first
        this.logger.error(`Falha ao conceder ${key}: ${(err as Error).message}`);
      }
    }
  }

  idempotencyKey(patientId: string, event: EligibleEvent, campaignId: string): string {
    // Challenges are once per campaign; everything else is scoped by the
    // event itself (never by a record id — deleting and re-creating a record
    // must not grant again).
    const scope = CAMPAIGN_SCOPED_RULES.has(event.ruleCode) ? campaignId : event.scope;
    return `${patientId}:${event.ruleCode}:${scope}`;
  }

  /**
   * One grant, atomically: lock the wallet (serialises the same patient), check
   * caps, insert the ledger row (unique key), update the wallet, flag risk.
   * Returns false when a cap blocks it.
   */
  async grant(
    walletId: string,
    patientId: string,
    rule: RewardRule,
    campaign: RewardCampaign,
    event: EligibleEvent,
    key: string,
    risk: RiskAssessment,
    now: Date,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (em) => {
      await em
        .getRepository(RewardWallet)
        .createQueryBuilder('w')
        .setLock('pessimistic_write')
        .where('w.id = :walletId', { walletId })
        .getOne();

      if (!(await this.withinCaps(em, patientId, rule, campaign, event))) return false;

      const points = rule.points * (event.units ?? 1);
      const review = rule.requiresReview || risk.score >= REVIEW_THRESHOLD;
      const tx = em.getRepository(PointsTransaction).create({
        patientId,
        walletId,
        type: 'credit',
        status: review ? 'pending' : 'approved',
        points,
        eventType: rule.code,
        sourceEntityType: event.sourceEntityType,
        sourceEntityId: event.sourceEntityId,
        campaignId: campaign.id,
        idempotencyKey: key,
        ruleVersion: rule.version,
        ruleKind: rule.kind,
        periodDay: event.periodDay ?? (rule.kind === 'one_time' ? null : dayKey(now)),
        periodWeek: event.periodWeek ?? (rule.kind === 'one_time' ? null : weekKey(now)),
        riskScore: risk.score,
        riskStatus: review ? 'review' : 'clear',
        description: event.description,
        metadata: null,
        approvedAt: review ? null : now,
      });
      const saved = await em.getRepository(PointsTransaction).save(tx);

      await em
        .getRepository(RewardWallet)
        .createQueryBuilder()
        .update()
        .set(
          review
            ? { pendingPoints: () => `pendingPoints + ${Number(points)}` }
            : {
                availablePoints: () => `availablePoints + ${Number(points)}`,
                lifetimeEarnedPoints: () => `lifetimeEarnedPoints + ${Number(points)}`,
              },
        )
        .where('id = :walletId', { walletId })
        .execute();

      if (review) {
        await em.getRepository(FraudEvent).save(
          em.getRepository(FraudEvent).create({
            patientId,
            eventType: rule.code,
            riskScore: risk.score,
            severity: risk.score >= REVIEW_THRESHOLD ? severityFor(risk.score) : 'low',
            status: 'open',
            ruleCode: risk.signals.length ? risk.signals.join(',') : 'RULE_REQUIRES_REVIEW',
            description: risk.signals.length
              ? `Concessão em análise: ${risk.signals.join(', ')}`
              : 'Regra configurada com revisão obrigatória',
            relatedTransactionId: saved.id,
            metadataMinimized: risk.metadata,
          }),
        );
      }
      return true;
    });
  }

  /** Per-rule limits plus the campaign's daily/weekly recurring caps. */
  private async withinCaps(
    em: EntityManager,
    patientId: string,
    rule: RewardRule,
    campaign: RewardCampaign,
    event: EligibleEvent,
  ): Promise<boolean> {
    const repo = em.getRepository(PointsTransaction);
    const live = { patientId, status: In([...LIVE_STATUSES]), type: 'credit' as const };

    if (rule.maxPerCampaign !== null) {
      const n = await repo.count({
        where: { ...live, eventType: rule.code, campaignId: campaign.id },
      });
      if (n >= rule.maxPerCampaign) return false;
    }
    if (rule.kind === 'one_time') return true;

    const sumPoints = async (where: Record<string, unknown>) => {
      const row = await repo
        .createQueryBuilder('t')
        .select('COALESCE(SUM(t.points), 0)', 'total')
        .where('t.patientId = :patientId', { patientId })
        .andWhere('t.type = :type', { type: 'credit' })
        .andWhere('t.status IN (:...statuses)', { statuses: [...LIVE_STATUSES] })
        .andWhere(
          Object.keys(where)
            .map((k) => (Array.isArray(where[k]) ? `t.${k} IN (:...${k})` : `t.${k} = :${k}`))
            .join(' AND '),
          where,
        )
        .getRawOne<{ total: string }>();
      return Number(row?.total ?? 0);
    };

    if (event.periodDay && rule.maxPerDay !== null) {
      const n = await repo.count({
        where: { ...live, eventType: rule.code, periodDay: event.periodDay },
      });
      if (n >= rule.maxPerDay) return false;
    }
    if (event.periodWeek && rule.maxPerWeek !== null) {
      const n = await repo.count({
        where: { ...live, eventType: rule.code, periodWeek: event.periodWeek },
      });
      if (n >= rule.maxPerWeek) return false;
    }
    if (rule.kind === 'daily' && event.periodDay) {
      const today = await sumPoints({ ruleKind: 'daily', periodDay: event.periodDay });
      if (today + rule.points > campaign.dailyRecurringCap) return false;
    }
    if (event.periodWeek) {
      const week = await sumPoints({ ruleKind: ['daily', 'weekly'], periodWeek: event.periodWeek });
      if (week + rule.points > campaign.weeklyRecurringCap) return false;
    }
    return true;
  }

  // ── Read models ─────────────────────────────────────────────────────────────

  async summary(patientId: string, now = new Date()): Promise<RewardsSummary> {
    const wallet = await this.getOrCreateWallet(patientId);
    const [rules, campaign, { snapshot }, offers] = await Promise.all([
      this.activeRules(now),
      this.activeCampaign(now),
      this.eligibility.snapshot(patientId, wallet.createdAt, now),
      this.offers.find({ where: { active: true }, order: { pointsCost: 'ASC' } }),
    ]);
    const txs = await this.transactions.find({
      select: ['eventType', 'status', 'periodDay', 'periodWeek', 'sourceEntityId', 'type'],
      where: {
        patientId,
        type: 'credit',
        status: Not('rejected'),
        reversalOfTransactionId: IsNull(),
      },
    });
    return buildSummary({ wallet, rules, campaign, snapshot, txs, now, offers });
  }

  async listTransactions(patientId: string, page = 1, limit = 20) {
    const take = Math.min(Math.max(limit, 1), 50);
    const skip = (Math.max(page, 1) - 1) * take;
    const [items, total] = await this.transactions.findAndCount({
      where: { patientId },
      order: { createdAt: 'DESC' },
      take,
      skip,
      select: ['id', 'type', 'status', 'points', 'description', 'eventType', 'createdAt'],
    });
    return { items, total, page: Math.max(page, 1), limit: take };
  }
}

/** Pure mapping to the app's read model (unit-tested). */
export function buildSummary(input: {
  wallet: RewardWallet;
  rules: Map<string, RewardRule>;
  campaign: Pick<RewardCampaign, 'dailyRecurringCap' | 'weeklyRecurringCap' | 'endsAt'> | null;
  snapshot: EligibilitySnapshot;
  txs: Pick<
    PointsTransaction,
    'eventType' | 'status' | 'periodDay' | 'periodWeek' | 'sourceEntityId'
  >[];
  now: Date;
  offers?: Pick<RewardOffer, 'title' | 'pointsCost' | 'startsAt' | 'endsAt'>[];
}): RewardsSummary {
  const { wallet, rules, campaign, snapshot, txs, now } = input;
  const liveOffers = (input.offers ?? [])
    .filter((o) => (!o.startsAt || o.startsAt <= now) && (!o.endsAt || o.endsAt > now))
    .sort((a, b) => a.pointsCost - b.pointsCost);
  const target =
    liveOffers.find((o) => o.pointsCost > wallet.availablePoints) ?? liveOffers[0] ?? null;
  const campaignActive = !!campaign;
  const today = dayKey(now);
  const thisWeek = weekKey(now);
  const statusOf = (match: (t: (typeof txs)[number]) => boolean): RuleStatus | null => {
    const found = txs.filter(match);
    if (found.some((t) => t.status === 'approved' || t.status === 'reversed')) return 'approved';
    if (found.some((t) => t.status === 'pending')) return 'pending';
    return null;
  };

  const weeklyRule = rules.get('weekly_consistency');
  const weekStatus = statusOf(
    (t) => t.eventType === 'weekly_consistency' && t.periodWeek === thisWeek,
  );
  const orgRule = rules.get('organization_challenge');
  const orgDone = snapshot.organizationSteps.filter((s) => s.done).length;

  const challenges: RewardsSummary['challenges'] = [];
  if (weeklyRule) {
    challenges.push({
      code: weeklyRule.code,
      title: weeklyRule.name,
      description: weeklyRule.description,
      progress: Math.min(snapshot.week.daysLogged, WEEKLY_DAYS_TARGET),
      target: WEEKLY_DAYS_TARGET,
      points: weeklyRule.points,
      status: weekStatus ?? (snapshot.week.daysLogged > 0 ? 'in_progress' : 'available'),
    });
  }
  if (orgRule) {
    challenges.push({
      code: orgRule.code,
      title: orgRule.name,
      description: orgRule.description,
      progress: orgDone,
      target: snapshot.organizationSteps.length,
      points: orgRule.points,
      status:
        statusOf((t) => t.eventType === 'organization_challenge') ??
        (orgDone > 0 ? 'in_progress' : 'available'),
      steps: snapshot.organizationSteps.map(({ label, done }) => ({ label, done })),
    });
  }
  const contRule = rules.get('continuity_challenge');
  if (contRule) {
    const steps = snapshot.continuitySteps ?? [];
    const contDone = steps.filter((s) => s.done).length;
    challenges.push({
      code: contRule.code,
      title: contRule.name,
      description: contRule.description,
      progress: contDone,
      target: steps.length,
      points: contRule.points,
      status:
        statusOf((t) => t.eventType === 'continuity_challenge') ??
        (contDone > 0 ? 'in_progress' : 'available'),
      steps: steps.map(({ label, done }) => ({ label, done })),
    });
  }

  const streakRule = rules.get('health_streak');
  let streak: RewardsSummary['streak'] = null;
  if (streakRule) {
    const cur = snapshot.streak.current;
    const levels = STREAK_LEVELS.map((l, idx) => ({
      key: l.key,
      label: l.label,
      target: l.target,
      windowDays: l.windowDays,
      points: streakRule.points * streakUnits(l, cur.cycle),
      done: idx < cur.levelIndex,
    }));
    streak = {
      cycle: cur.cycle,
      level: cur.level.key,
      levelLabel: cur.level.label,
      progress: cur.progress,
      target: cur.level.target,
      windowStart: cur.windowStart,
      windowEnd: cur.windowEnd,
      points: streakRule.points * cur.units,
      levels,
    };
    challenges.unshift({
      code: streakRule.code,
      title: `${streakRule.name} · nível ${cur.level.label.toLowerCase()}`,
      description: `Registre sua saúde em ${cur.level.target} dias diferentes até ${shortDay(cur.windowEnd)}. Ciclo ${cur.cycle}.`,
      progress: cur.progress,
      target: cur.level.target,
      points: streak.points,
      status: cur.progress > 0 ? 'in_progress' : 'available',
      steps: levels.map((l) => ({
        label: `${l.label}: ${l.target} dias em ${l.windowDays} · ${l.points} pts`,
        done: l.done,
      })),
    });
  }

  const ruleList: RewardsSummary['rules'] = [];
  for (const rule of rules.values()) {
    if (
      rule.code === 'weekly_consistency' ||
      rule.code === 'health_streak' ||
      CAMPAIGN_SCOPED_RULES.has(rule.code)
    )
      continue;
    const mine = (t: (typeof txs)[number]) => t.eventType === rule.code;
    let status: RuleStatus;
    let progress: number | undefined;
    let target: number | undefined;
    if (rule.code === 'first_health_record') {
      target = rule.maxPerCampaign ?? 4;
      progress = Math.min(txs.filter((t) => mine(t) && t.status !== 'pending').length, target);
      const pending = txs.some((t) => mine(t) && t.status === 'pending');
      status =
        progress >= target
          ? 'approved'
          : pending
            ? 'pending'
            : progress > 0
              ? 'in_progress'
              : 'available';
    } else if (rule.kind === 'daily') {
      status = statusOf((t) => mine(t) && t.periodDay === today) ?? 'available';
      target = rule.maxPerWeek ?? undefined;
      progress = target
        ? txs.filter((t) => mine(t) && t.periodWeek === thisWeek).length
        : undefined;
    } else if (rule.kind === 'weekly') {
      status = statusOf((t) => mine(t) && t.periodWeek === thisWeek) ?? 'available';
    } else {
      status = statusOf(mine) ?? 'available';
    }
    ruleList.push({
      code: rule.code,
      title: rule.name,
      description: rule.description,
      points: rule.points,
      kind: rule.kind,
      status,
      ...(progress !== undefined ? { progress } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(rule.maxPerWeek ? { maxPerWeek: rule.maxPerWeek } : {}),
    });
  }
  // One-time first, then daily, then weekly; pending/available before approved.
  const kindOrder: Record<string, number> = { one_time: 0, daily: 1, weekly: 2 };
  ruleList.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind]);

  const walletStatus = !snapshot.participant ? 'ineligible' : wallet.status;
  return {
    wallet: {
      availablePoints: wallet.availablePoints,
      pendingPoints: wallet.pendingPoints,
      lifetimeEarnedPoints: wallet.lifetimeEarnedPoints,
      lifetimeRedeemedPoints: wallet.lifetimeRedeemedPoints ?? 0,
      status: walletStatus,
    },
    week: {
      key: thisWeek,
      daysLogged: Math.min(snapshot.week.daysLogged, WEEKLY_DAYS_TARGET),
      daysTarget: WEEKLY_DAYS_TARGET,
      bonusPoints: weeklyRule?.points ?? 0,
      completed: weekStatus === 'approved' || weekStatus === 'pending',
    },
    challenges: campaignActive ? challenges : [],
    streak: campaignActive ? streak : null,
    rules: campaignActive ? ruleList : [],
    limits: campaign
      ? {
          dailyPoints: campaign.dailyRecurringCap,
          weeklyPoints: campaign.weeklyRecurringCap,
          campaignEndsAt: campaign.endsAt ? new Date(campaign.endsAt).toISOString() : null,
        }
      : null,
    nextOffer: target
      ? {
          title: target.title,
          pointsCost: target.pointsCost,
          missingPoints: Math.max(target.pointsCost - wallet.availablePoints, 0),
        }
      : null,
  };
}
