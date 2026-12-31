/**
 * Named *.testspec.ts on purpose: excluded from the production build
 * (tsconfig.build.json ignores files ending in "spec.ts") but not picked up by Jest as a
 * suite (its testRegex requires ".spec.ts").
 *
 * In-memory stand-ins for the pieces of TypeORM the rewards services use, so
 * the specs exercise real ledger behaviour: unique idempotency keys, caps
 * (count/sum queries), atomic wallet increments and row locks.
 */
import { FraudEvent } from '../entities/fraud-event.entity';
import { FraudReview } from '../entities/fraud-review.entity';
import { PointsTransaction } from '../entities/points-transaction.entity';
import { RewardOffer } from '../entities/reward-offer.entity';
import { RewardCampaign } from '../entities/reward-campaign.entity';
import { RewardRule } from '../entities/reward-rule.entity';
import { RewardWallet } from '../entities/reward-wallet.entity';

let seq = 0;
const id = () => `id-${++seq}`;

const matches = (row: any, where: Record<string, any> = {}) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && '_type' in v) {
      if (v._type === 'in') return v._value.includes(row[k]);
      if (v._type === 'not') return row[k] !== v._value;
      if (v._type === 'isNull') return row[k] === null || row[k] === undefined;
      if (v._type === 'lessThanOrEqual') return row[k] <= v._value;
    }
    return row[k] === v;
  });

export class FakeRepo<T extends Record<string, any>> {
  rows: T[] = [];
  constructor(private readonly uniqueKey?: keyof T) {}

  create = (x: Partial<T>) => ({ ...x }) as T;

  save = async (x: T) => {
    if (
      this.uniqueKey &&
      this.rows.some((r) => r[this.uniqueKey!] === x[this.uniqueKey!] && r.id !== x.id)
    ) {
      throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
    }
    const existing = x.id ? this.rows.find((r) => r.id === x.id) : undefined;
    if (existing) return Object.assign(existing, x);
    const row = { createdAt: new Date(), ...x, id: x.id ?? id() } as T;
    this.rows.push(row);
    return row;
  };

  find = async (opts: any = {}) => this.rows.filter((r) => matches(r, opts.where));
  findOne = async (opts: any = {}) => this.rows.find((r) => matches(r, opts.where)) ?? null;
  findOneOrFail = async (opts: any = {}) => {
    const r = await this.findOne(opts);
    if (!r) throw new Error('not found');
    return r;
  };
  count = async (opts: any = {}) => this.rows.filter((r) => matches(r, opts.where)).length;
  findAndCount = async (opts: any = {}) => {
    const all = await this.find(opts);
    return [all, all.length];
  };
  update = async (rowId: string | Record<string, any>, patch: Partial<T>) => {
    const where = typeof rowId === 'string' ? { id: rowId } : rowId;
    this.rows.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, patch));
  };

  /** Supports: lock+getOne, update().set(fn).execute(), insert().values().orIgnore(), SUM(points). */
  createQueryBuilder = () => {
    const params: Record<string, any> = {};
    let setValues: Record<string, any> | null = null;
    let insertValues: any = null;
    const qb: any = {
      setLock: () => qb,
      select: () => qb,
      where: (_: string, p: any = {}) => (Object.assign(params, p), qb),
      andWhere: (_: string, p: any = {}) => (Object.assign(params, p), qb),
      update: () => qb,
      insert: () => qb,
      values: (v: any) => ((insertValues = v), qb),
      orIgnore: () => qb,
      set: (v: Record<string, any>) => ((setValues = v), qb),
      getOne: async () => this.rows.find((r) => r.id === (params.id ?? params.walletId)) ?? null,
      execute: async () => {
        if (insertValues) {
          const key = this.uniqueKey;
          if (!key || !this.rows.some((r) => r[key] === insertValues[key])) {
            this.rows.push({ id: id(), createdAt: new Date(), ...defaults(insertValues) } as any);
          }
          return;
        }
        const row: any = this.rows.find((r) => r.id === (params.walletId ?? params.id));
        for (const [col, v] of Object.entries(setValues ?? {})) {
          if (typeof v === 'function') {
            const m = /\+\s*\(?(-?\d+)\)?/.exec(v());
            row[col] = (row[col] ?? 0) + Number(m?.[1] ?? 0);
          } else row[col] = v;
        }
      },
      getRawOne: async () => {
        const total = this.rows
          .filter(
            (r: any) =>
              r.patientId === params.patientId &&
              r.type === params.type &&
              params.statuses.includes(r.status) &&
              (params.ruleKind === undefined ||
                (Array.isArray(params.ruleKind)
                  ? params.ruleKind.includes(r.ruleKind)
                  : r.ruleKind === params.ruleKind)) &&
              (params.periodDay === undefined || r.periodDay === params.periodDay) &&
              (params.periodWeek === undefined || r.periodWeek === params.periodWeek),
          )
          .reduce((s: number, r: any) => s + r.points, 0);
        return { total: String(total) };
      },
    };
    return qb;
  };
}

const defaults = (v: any) => ({
  availablePoints: 0,
  pendingPoints: 0,
  lifetimeEarnedPoints: 0,
  lifetimeRedeemedPoints: 0,
  status: 'active',
  suspendedReason: null,
  lastEvaluatedAt: null,
  ...v,
});

export function fakeDb() {
  const repos = new Map<any, FakeRepo<any>>([
    [RewardWallet, new FakeRepo<RewardWallet>('patientId')],
    [PointsTransaction, new FakeRepo<PointsTransaction>('idempotencyKey')],
    [RewardRule, new FakeRepo<RewardRule>('code')],
    [RewardCampaign, new FakeRepo<RewardCampaign>('code')],
    [FraudEvent, new FakeRepo<FraudEvent>()],
    [FraudReview, new FakeRepo<FraudReview>()],
    [RewardOffer, new FakeRepo<RewardOffer>('code')],
  ]);
  const em = { getRepository: (entity: any) => repos.get(entity)! };
  const dataSource: any = {
    transaction: async (cb: (em: any) => any) => cb(em),
    getRepository: em.getRepository,
    query: jest.fn().mockResolvedValue([]),
  };
  return {
    dataSource,
    wallets: repos.get(RewardWallet)! as FakeRepo<RewardWallet>,
    transactions: repos.get(PointsTransaction)! as FakeRepo<PointsTransaction>,
    rules: repos.get(RewardRule)! as FakeRepo<RewardRule>,
    campaigns: repos.get(RewardCampaign)! as FakeRepo<RewardCampaign>,
    fraudEvents: repos.get(FraudEvent)! as FakeRepo<FraudEvent>,
    fraudReviews: repos.get(FraudReview)! as FakeRepo<FraudReview>,
    offers: repos.get(RewardOffer)! as FakeRepo<RewardOffer>,
  };
}

export const rule = (over: Partial<RewardRule> = {}): RewardRule =>
  ({
    id: id(),
    code: 'hydration_day',
    campaignId: null,
    name: 'Registrar água no dia',
    description: null,
    kind: 'daily',
    points: 2,
    enabled: true,
    maxPerDay: 1,
    maxPerWeek: 5,
    maxPerCampaign: null,
    cooldownSeconds: null,
    requiresReview: false,
    validFrom: null,
    validUntil: null,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as RewardRule;

export const campaign = (over: Partial<RewardCampaign> = {}): RewardCampaign =>
  ({
    id: 'campaign-1',
    code: 'hispora-beneficios',
    name: 'Hispora Benefícios',
    description: null,
    status: 'active',
    startsAt: new Date('2026-01-01T00:00:00Z'),
    endsAt: null,
    dailyRecurringCap: 10,
    weeklyRecurringCap: 40,
    maxParticipants: null,
    terms: null,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }) as RewardCampaign;
