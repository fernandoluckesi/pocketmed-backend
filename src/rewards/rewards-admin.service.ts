import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AuditAction, AuditResourceType } from '../audit/audit.constants';
import { AuditService } from '../audit/audit.service';
import { FraudEvent } from '../entities/fraud-event.entity';
import { FraudReview } from '../entities/fraud-review.entity';
import { PointsTransaction } from '../entities/points-transaction.entity';
import { RewardCampaign } from '../entities/reward-campaign.entity';
import { RewardRule } from '../entities/reward-rule.entity';
import { RewardWallet } from '../entities/reward-wallet.entity';
import {
  AdminTransactionsQueryDto,
  FraudEventsQueryDto,
  ManualAdjustmentDto,
  ReverseTransactionDto,
  ReviewFraudEventDto,
  UpdateCampaignDto,
  UpdateRuleDto,
  UpdateWalletDto,
} from './dto/rewards.dto';
import { RewardsService } from './rewards.service';

const page = (q: { page?: number; limit?: number }) => {
  const take = Math.min(Math.max(q.limit ?? 20, 1), 50);
  return { take, skip: (Math.max(q.page ?? 1, 1) - 1) * take };
};

/** Diff of the fields actually changed, for the audit trail. */
function diff<T extends object>(before: T, after: T, keys: (keyof T)[]) {
  const changed: Record<string, { before: unknown; after: unknown }> = {};
  for (const k of keys) {
    const a = before[k] instanceof Date ? (before[k] as Date).toISOString() : before[k];
    const b = after[k] instanceof Date ? (after[k] as Date).toISOString() : after[k];
    if (a !== b) changed[String(k)] = { before: a, after: b };
  }
  return changed;
}

/**
 * Backoffice operations for Hispora Benefícios. Every change requires a reason,
 * runs in a transaction and lands in the audit trail. Balances only move
 * through ledger rows — never by editing a wallet directly.
 */
@Injectable()
export class RewardsAdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly rewards: RewardsService,
    @InjectRepository(RewardRule) private readonly rules: Repository<RewardRule>,
    @InjectRepository(RewardCampaign) private readonly campaigns: Repository<RewardCampaign>,
    @InjectRepository(PointsTransaction)
    private readonly transactions: Repository<PointsTransaction>,
    @InjectRepository(FraudEvent) private readonly fraudEvents: Repository<FraudEvent>,
    @InjectRepository(FraudReview) private readonly fraudReviews: Repository<FraudReview>,
  ) {}

  // ── Rules & campaigns ───────────────────────────────────────────────────────

  listRules() {
    return this.rules.find({ order: { kind: 'ASC', code: 'ASC' } });
  }

  async updateRule(code: string, dto: UpdateRuleDto, actorId: string) {
    const rule = await this.rules.findOne({ where: { code } });
    if (!rule) throw new NotFoundException('Regra não encontrada.');
    const before = { ...rule };
    const { reason, validFrom, validUntil, ...rest } = dto;
    Object.assign(rule, rest);
    if (validFrom !== undefined) rule.validFrom = validFrom ? new Date(validFrom) : null;
    if (validUntil !== undefined) rule.validUntil = validUntil ? new Date(validUntil) : null;
    const changed = diff(before, rule, [
      'points',
      'enabled',
      'maxPerDay',
      'maxPerWeek',
      'maxPerCampaign',
      'requiresReview',
      'validFrom',
      'validUntil',
      'name',
      'description',
    ]);
    if (Object.keys(changed).length === 0) return rule;
    rule.version += 1;
    const saved = await this.rules.save(rule);
    await this.audit.record({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.REWARD_RULE,
      resourceId: rule.id,
      success: true,
      reason,
      changedFields: changed,
      metadata: { code, version: rule.version, actorId },
    });
    return saved;
  }

  listCampaigns() {
    return this.campaigns.find({ order: { createdAt: 'DESC' } });
  }

  async updateCampaign(id: string, dto: UpdateCampaignDto, actorId: string) {
    const campaign = await this.campaigns.findOne({ where: { id } });
    if (!campaign) throw new NotFoundException('Campanha não encontrada.');
    const before = { ...campaign };
    const { reason, startsAt, endsAt, ...rest } = dto;
    Object.assign(campaign, rest);
    if (startsAt !== undefined) campaign.startsAt = new Date(startsAt);
    if (endsAt !== undefined) campaign.endsAt = endsAt ? new Date(endsAt) : null;
    if (campaign.endsAt && campaign.endsAt <= campaign.startsAt) {
      throw new BadRequestException('O fim da campanha deve ser depois do início.');
    }
    const changed = diff(before, campaign, [
      'status',
      'startsAt',
      'endsAt',
      'dailyRecurringCap',
      'weeklyRecurringCap',
      'name',
      'description',
      'terms',
    ]);
    if (Object.keys(changed).length === 0) return campaign;
    campaign.version += 1;
    const saved = await this.campaigns.save(campaign);
    await this.audit.record({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.REWARD_CAMPAIGN,
      resourceId: id,
      success: true,
      reason,
      changedFields: changed,
      metadata: { version: campaign.version, actorId },
    });
    return saved;
  }

  // ── Ledger ──────────────────────────────────────────────────────────────────

  async listTransactions(q: AdminTransactionsQueryDto) {
    const where: Record<string, unknown> = {};
    if (q.patientId) where.patientId = q.patientId;
    if (q.status) where.status = q.status;
    const [items, total] = await this.transactions.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      ...page(q),
    });
    return { items, total };
  }

  /** Reverses an approved credit/adjustment with a linked negative row. */
  async reverseTransaction(id: string, dto: ReverseTransactionDto, actorId: string) {
    const result = await this.dataSource.transaction(async (em) => {
      const tx = await em
        .getRepository(PointsTransaction)
        .createQueryBuilder('t')
        .setLock('pessimistic_write')
        .where('t.id = :id', { id })
        .getOne();
      if (!tx) throw new NotFoundException('Transação não encontrada.');
      if (
        tx.status !== 'approved' ||
        tx.points <= 0 ||
        !['credit', 'adjustment'].includes(tx.type)
      ) {
        throw new ConflictException('Só é possível estornar créditos aprovados.');
      }
      await this.lockWallet(em, tx.walletId);
      await em.getRepository(PointsTransaction).update(tx.id, { status: 'reversed' });
      const reversal = await em.getRepository(PointsTransaction).save(
        em.getRepository(PointsTransaction).create({
          patientId: tx.patientId,
          walletId: tx.walletId,
          type: 'reversal',
          status: 'approved',
          points: -tx.points,
          eventType: tx.eventType,
          campaignId: tx.campaignId,
          idempotencyKey: `reversal:${tx.id}`,
          ruleVersion: tx.ruleVersion,
          description: 'Estorno de pontos',
          metadata: { reason: dto.reason },
          reversalOfTransactionId: tx.id,
          actorId,
          approvedAt: new Date(),
        }),
      );
      await this.moveWallet(em, tx.walletId, { available: -tx.points, lifetimeEarned: -tx.points });
      return { original: tx.id, reversal: reversal.id, patientId: tx.patientId, points: tx.points };
    });
    await this.audit.record({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.REWARD_TRANSACTION,
      resourceId: id,
      patientId: result.patientId,
      success: true,
      reason: dto.reason,
      metadata: {
        operation: 'reversal',
        reversalId: result.reversal,
        points: result.points,
        actorId,
      },
    });
    return result;
  }

  async manualAdjustment(dto: ManualAdjustmentDto, actorId: string) {
    const wallet = await this.rewards.getOrCreateWallet(dto.patientId);
    const result = await this.dataSource.transaction(async (em) => {
      await this.lockWallet(em, wallet.id);
      const tx = await em.getRepository(PointsTransaction).save(
        em.getRepository(PointsTransaction).create({
          patientId: dto.patientId,
          walletId: wallet.id,
          type: 'adjustment',
          status: 'approved',
          points: dto.points,
          eventType: 'manual_adjustment',
          idempotencyKey: `adjustment:${randomUUID()}`,
          description: dto.points > 0 ? 'Crédito manual' : 'Débito manual',
          metadata: { reason: dto.reason },
          actorId,
          approvedAt: new Date(),
        }),
      );
      await this.moveWallet(em, wallet.id, {
        available: dto.points,
        lifetimeEarned: dto.points > 0 ? dto.points : 0,
      });
      return tx;
    });
    await this.audit.record({
      action: AuditAction.CREATE,
      resourceType: AuditResourceType.REWARD_TRANSACTION,
      resourceId: result.id,
      patientId: dto.patientId,
      success: true,
      reason: dto.reason,
      metadata: { operation: 'manual_adjustment', points: dto.points, actorId },
    });
    return result;
  }

  async updateWallet(patientId: string, dto: UpdateWalletDto, actorId: string) {
    const wallet = await this.rewards.getOrCreateWallet(patientId);
    const before = wallet.status;
    await this.dataSource.getRepository(RewardWallet).update(wallet.id, {
      status: dto.status,
      suspendedReason: dto.status === 'suspended' ? dto.reason : null,
    });
    await this.audit.record({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.REWARD_WALLET,
      resourceId: wallet.id,
      patientId,
      success: true,
      reason: dto.reason,
      changedFields: { status: { before, after: dto.status } },
      metadata: { actorId },
    });
    return { patientId, status: dto.status };
  }

  // ── Fraud review ────────────────────────────────────────────────────────────

  async listFraudEvents(q: FraudEventsQueryDto) {
    const where: Record<string, unknown> = {};
    if (q.status) where.status = q.status;
    if (q.severity) where.severity = q.severity;
    const [items, total] = await this.fraudEvents.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      ...page(q),
    });
    return { items, total };
  }

  async getFraudEvent(id: string) {
    const event = await this.fraudEvents.findOne({ where: { id } });
    if (!event) throw new NotFoundException('Evento não encontrado.');
    const [transaction, reviews] = await Promise.all([
      event.relatedTransactionId
        ? this.transactions.findOne({ where: { id: event.relatedTransactionId } })
        : null,
      this.fraudReviews.find({ where: { fraudEventId: id }, order: { createdAt: 'ASC' } }),
    ]);
    // Minimal context only: no health content, no clinical data.
    return { event, transaction, reviews };
  }

  async reviewFraudEvent(id: string, dto: ReviewFraudEventDto, actorId: string) {
    const outcome = await this.dataSource.transaction(async (em) => {
      const event = await em
        .getRepository(FraudEvent)
        .createQueryBuilder('e')
        .setLock('pessimistic_write')
        .where('e.id = :id', { id })
        .getOne();
      if (!event) throw new NotFoundException('Evento não encontrado.');
      if (event.status !== 'open') throw new ConflictException('Este evento já foi decidido.');

      await em.getRepository(FraudReview).save(
        em.getRepository(FraudReview).create({
          fraudEventId: id,
          reviewerUserId: actorId,
          decision: dto.decision,
          reason: dto.reason,
        }),
      );
      if (dto.decision === 'keep_pending') return { event, points: 0 };

      const tx = event.relatedTransactionId
        ? await em
            .getRepository(PointsTransaction)
            .findOne({ where: { id: event.relatedTransactionId } })
        : null;
      let points = 0;
      if (tx && tx.status === 'pending') {
        await this.lockWallet(em, tx.walletId);
        points = tx.points;
        if (dto.decision === 'approve') {
          await em.getRepository(PointsTransaction).update(tx.id, {
            status: 'approved',
            approvedAt: new Date(),
            actorId,
          });
          await this.moveWallet(em, tx.walletId, {
            pending: -points,
            available: points,
            lifetimeEarned: points,
          });
        } else {
          await em.getRepository(PointsTransaction).update(tx.id, { status: 'rejected', actorId });
          await this.moveWallet(em, tx.walletId, { pending: -points });
        }
      }
      await em.getRepository(FraudEvent).update(id, {
        status: dto.decision === 'approve' ? 'approved' : 'rejected',
        resolvedAt: new Date(),
      });
      return { event, points };
    });
    await this.audit.record({
      action:
        dto.decision === 'approve'
          ? AuditAction.APPROVE
          : dto.decision === 'reject'
            ? AuditAction.REJECT
            : AuditAction.UPDATE,
      resourceType: AuditResourceType.FRAUD_EVENT,
      resourceId: id,
      patientId: outcome.event.patientId,
      success: true,
      reason: dto.reason,
      metadata: { decision: dto.decision, points: outcome.points, actorId },
    });
    return { id, decision: dto.decision };
  }

  // ── Reports ─────────────────────────────────────────────────────────────────

  async reports() {
    const [totals] = await this.dataSource.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'approved' AND points > 0 THEN points END), 0) AS issued,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN points END), 0) AS pending,
        COALESCE(SUM(CASE WHEN status = 'rejected' THEN points END), 0) AS rejected,
        COALESCE(SUM(CASE WHEN type = 'reversal' THEN -points END), 0) AS reversed
      FROM points_transactions`);
    const [participants] = await this.dataSource.query(
      `SELECT COUNT(*) AS total, SUM(status = 'suspended') AS suspended FROM reward_wallets`,
    );
    const fraud = await this.dataSource.query(
      'SELECT status, severity, COUNT(*) AS c FROM fraud_events GROUP BY status, severity',
    );
    // Wallet must equal the ledger. A reversed credit (+p, status reversed) and
    // its reversal row (−p, approved) cancel out, so available = Σ points of
    // approved + reversed rows; pending = Σ pending.
    const [mismatch] = await this.dataSource.query(`
      SELECT COUNT(*) AS c FROM reward_wallets w
      LEFT JOIN (
        SELECT walletId,
          SUM(CASE WHEN status IN ('approved','reversed') THEN points ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'pending' THEN points ELSE 0 END) AS pending
        FROM points_transactions GROUP BY walletId
      ) l ON l.walletId = w.id
      WHERE w.availablePoints <> COALESCE(l.approved, 0) OR w.pendingPoints <> COALESCE(l.pending, 0)`);
    return {
      points: {
        issued: Number(totals.issued),
        pending: Number(totals.pending),
        rejected: Number(totals.rejected),
        reversed: Number(totals.reversed),
      },
      participants: {
        total: Number(participants.total),
        suspended: Number(participants.suspended ?? 0),
      },
      fraudEvents: fraud.map((r: any) => ({
        status: r.status,
        severity: r.severity,
        count: Number(r.c),
      })),
      reconciliation: { walletsOutOfSync: Number(mismatch.c) },
    };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private lockWallet(em: EntityManager, walletId: string) {
    return em
      .getRepository(RewardWallet)
      .createQueryBuilder('w')
      .setLock('pessimistic_write')
      .where('w.id = :walletId', { walletId })
      .getOne();
  }

  /** Atomic increments; values are integers validated upstream. */
  private moveWallet(
    em: EntityManager,
    walletId: string,
    delta: { available?: number; pending?: number; lifetimeEarned?: number },
  ) {
    const set: Record<string, () => string> = {};
    const inc = (col: string, n?: number) => {
      if (n) set[col] = () => `${col} + (${Math.trunc(n)})`;
    };
    inc('availablePoints', delta.available);
    inc('pendingPoints', delta.pending);
    inc('lifetimeEarnedPoints', delta.lifetimeEarned);
    if (Object.keys(set).length === 0) return Promise.resolve();
    return em
      .getRepository(RewardWallet)
      .createQueryBuilder()
      .update()
      .set(set)
      .where('id = :walletId', { walletId })
      .execute();
  }
}
