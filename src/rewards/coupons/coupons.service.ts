import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  DataSource,
  EntityManager,
  In,
  LessThanOrEqual,
  MoreThanOrEqual,
  Not,
  Repository,
} from 'typeorm';
import { AuditAction, AuditResourceType } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { couponProviderCredentials } from '../../common/coupon-provider-credentials';
import { CouponRedemptionEvent } from '../../entities/coupon-redemption-event.entity';
import { CouponRedemption, CouponRedemptionStatus } from '../../entities/coupon-redemption.entity';
import { CouponWebhookEvent } from '../../entities/coupon-webhook-event.entity';
import { PointsTransaction } from '../../entities/points-transaction.entity';
import { RewardOffer } from '../../entities/reward-offer.entity';
import { RewardWallet } from '../../entities/reward-wallet.entity';
import { RewardsService } from '../rewards.service';
import { CouponProviderClient, CouponProviderError, ProviderOrder } from './coupon-provider.client';

export const MAX_REDEMPTIONS_PER_DAY = 3;
export const MAX_ISSUE_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000];
const WEBHOOK_TOLERANCE_S = 300;
/** Statuses that count against per-user limits and stock. */
const LIVE_COUPON: CouponRedemptionStatus[] = ['processing', 'issued', 'redeemed', 'expired'];

export type OfferBlockReason =
  | 'insufficient_points'
  | 'out_of_stock'
  | 'limit_reached'
  | 'daily_limit'
  | 'not_eligible'
  | 'suspended';

export interface OfferView {
  id: string;
  code: string;
  title: string;
  description: string | null;
  partnerName: string;
  category: string;
  pointsCost: number;
  faceValueCents: number;
  minPurchaseCents: number | null;
  validityDays: number;
  terms: string | null;
  canRedeem: boolean;
  blockedReason: OfferBlockReason | null;
  missingPoints: number;
}

export interface CouponView {
  id: string;
  offerTitle: string;
  partnerName: string;
  pointsCost: number;
  faceValueCents: number;
  minPurchaseCents: number | null;
  status: CouponRedemptionStatus;
  code: string | null;
  pin: string | null;
  issuedAt: Date | null;
  expiresAt: Date | null;
  redeemedAt: Date | null;
  redeemedMerchant: string | null;
  createdAt: Date;
  failureMessage: string | null;
  /** True while the provider is the sandbox: the app may simulate a store using it. */
  simulated: boolean;
}

const isDuplicateKey = (err: any) =>
  err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062 || /duplicate/i.test(String(err?.message));

const FAILURE_MESSAGES: Record<string, string> = {
  OUT_OF_STOCK: 'O parceiro está sem estoque deste cupom no momento.',
  PRODUCT_UNAVAILABLE: 'Este cupom não está disponível no parceiro no momento.',
  PRODUCT_NOT_FOUND: 'Este cupom não está disponível no parceiro no momento.',
};

/** Parses and verifies `t=<unix>,v1=<hex>` against the raw body. */
export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const [k, ...v] = p.trim().split('=');
      return [k, v.join('=')];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowSeconds - t) > WEBHOOK_TOLERANCE_S || !parts.v1) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(parts.v1));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Hispora Benefícios — coupons. Hispora's own record of every coupon bought
 * with points, sitting between the app and the coupon provider:
 *
 *  1. redeem: one DB transaction locks the wallet, checks balance/limits/stock,
 *     debits the points (ledger) and creates the redemption as `processing`;
 *  2. then the provider is called with Idempotency-Key = redemption id;
 *     success → `issued` (code/PIN/expiry stored); definitive refusal →
 *     `failed` + points refunded; timeout/5xx → stays `processing` and the
 *     reconciler retries with the same key (never two vouchers);
 *  3. usage/expiry/cancel arrive by signed webhook (deduplicated by event id).
 *
 * Every step is written to coupon_redemption_events; provider calls to
 * coupon_provider_logs; money-relevant actions to the audit trail.
 */
@Injectable()
export class CouponsService {
  private readonly logger = new Logger(CouponsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly rewards: RewardsService,
    private readonly provider: CouponProviderClient,
    private readonly audit: AuditService,
    @InjectRepository(RewardOffer) private readonly offers: Repository<RewardOffer>,
    @InjectRepository(CouponRedemption) private readonly redemptions: Repository<CouponRedemption>,
    @InjectRepository(CouponRedemptionEvent)
    private readonly events: Repository<CouponRedemptionEvent>,
  ) {}

  // ── Catalog ─────────────────────────────────────────────────────────────────

  async activeOffers(now = new Date()): Promise<RewardOffer[]> {
    const list = await this.offers.find({
      where: { active: true },
      order: { sortOrder: 'ASC', pointsCost: 'ASC' },
    });
    return list.filter((o) => (!o.startsAt || o.startsAt <= now) && (!o.endsAt || o.endsAt > now));
  }

  async listOffers(patientId: string, now = new Date()): Promise<OfferView[]> {
    const wallet = await this.rewards.getOrCreateWallet(patientId);
    const [offers, eligible, recent, today] = await Promise.all([
      this.activeOffers(now),
      this.isEligible(patientId),
      this.recentCountByOffer(patientId, now),
      this.countToday(patientId, now),
    ]);
    return offers.map((o) =>
      offerView(o, {
        available: wallet.availablePoints,
        suspended: wallet.status === 'suspended',
        eligible,
        recentForOffer: recent.get(o.id) ?? 0,
        today,
      }),
    );
  }

  private async isEligible(patientId: string): Promise<boolean> {
    const [p] = await this.dataSource.query(
      `SELECT type, isShadow, deletionRequestedAt, deletedAt, emailVerified FROM patients WHERE id = ?`,
      [patientId],
    );
    return (
      !!p &&
      p.type === 'patient' &&
      !Number(p.isShadow) &&
      !p.deletionRequestedAt &&
      !p.deletedAt &&
      !!Number(p.emailVerified)
    );
  }

  private async recentCountByOffer(patientId: string, now: Date): Promise<Map<string, number>> {
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const rows = await this.redemptions.find({
      select: ['offerId'],
      where: { patientId, status: In(LIVE_COUPON), createdAt: MoreThanOrEqual(since) },
    });
    const map = new Map<string, number>();
    for (const r of rows) map.set(r.offerId, (map.get(r.offerId) ?? 0) + 1);
    return map;
  }

  private countToday(patientId: string, now: Date, em?: EntityManager): Promise<number> {
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const repo = em ? em.getRepository(CouponRedemption) : this.redemptions;
    return repo.count({
      where: { patientId, status: Not('failed'), createdAt: MoreThanOrEqual(since) },
    });
  }

  // ── Redeem ──────────────────────────────────────────────────────────────────

  async redeem(patientId: string, offerId: string, now = new Date()): Promise<CouponView> {
    const wallet = await this.rewards.getOrCreateWallet(patientId);
    if (!(await this.isEligible(patientId))) {
      throw new ForbiddenException({
        code: 'NOT_ELIGIBLE',
        message: 'Sua conta não pode resgatar benefícios.',
      });
    }
    const offer = (await this.activeOffers(now)).find((o) => o.id === offerId);
    if (!offer) throw new NotFoundException('Benefício não encontrado ou indisponível.');

    const redemption = await this.dataSource.transaction(async (em) => {
      const locked = await em
        .getRepository(RewardWallet)
        .createQueryBuilder('w')
        .setLock('pessimistic_write')
        .where('w.id = :id', { id: wallet.id })
        .getOneOrFail();
      if (locked.status === 'suspended') {
        throw new ForbiddenException({
          code: 'SUSPENDED',
          message: 'Sua participação no programa está pausada.',
        });
      }
      if (locked.availablePoints < offer.pointsCost) {
        throw new ConflictException({
          code: 'INSUFFICIENT_POINTS',
          message: 'Você ainda não tem pontos disponíveis suficientes para este benefício.',
        });
      }
      const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const recent = await em.getRepository(CouponRedemption).count({
        where: { patientId, offerId, status: In(LIVE_COUPON), createdAt: MoreThanOrEqual(since) },
      });
      if (recent >= offer.maxPerUserPer30Days) {
        throw new ConflictException({
          code: 'LIMIT_REACHED',
          message: 'Você atingiu o limite de resgates deste benefício por enquanto.',
        });
      }
      if ((await this.countToday(patientId, now, em)) >= MAX_REDEMPTIONS_PER_DAY) {
        throw new ConflictException({
          code: 'DAILY_LIMIT',
          message: 'Você atingiu o limite de resgates de hoje. Tente novamente amanhã.',
        });
      }
      // Reserve our stock atomically (no oversell under concurrency).
      const reserved = await em
        .getRepository(RewardOffer)
        .createQueryBuilder()
        .update()
        .set({ issuedCount: () => 'issuedCount + 1' })
        .where('id = :id AND (stockLimit IS NULL OR issuedCount < stockLimit)', { id: offer.id })
        .execute();
      if (!reserved.affected) {
        throw new ConflictException({ code: 'OUT_OF_STOCK', message: 'Benefício esgotado.' });
      }

      const repo = em.getRepository(CouponRedemption);
      const r = await repo.save(
        repo.create({
          patientId,
          walletId: wallet.id,
          offerId: offer.id,
          offerCode: offer.code,
          offerTitle: offer.title,
          partnerName: offer.partnerName,
          pointsCost: offer.pointsCost,
          faceValueCents: offer.faceValueCents,
          minPurchaseCents: offer.minPurchaseCents,
          partnerFundedPercent: offer.partnerFundedPercent,
          hisporaCostCents: Math.round(
            (offer.faceValueCents * (100 - offer.partnerFundedPercent)) / 100,
          ),
          provider: this.provider.provider,
          providerSku: offer.providerSku,
          status: 'processing',
          attempts: 0,
          nextAttemptAt: new Date(now.getTime() - 1000),
        }),
      );
      const txRepo = em.getRepository(PointsTransaction);
      const debit = await txRepo.save(
        txRepo.create({
          patientId,
          walletId: wallet.id,
          type: 'debit',
          status: 'approved',
          points: -offer.pointsCost,
          eventType: 'coupon_redemption',
          sourceEntityType: 'coupon_redemption',
          sourceEntityId: r.id,
          campaignId: null,
          idempotencyKey: `coupon-redemption:${r.id}`,
          ruleVersion: offer.version,
          ruleKind: null,
          periodDay: null,
          periodWeek: null,
          riskScore: 0,
          riskStatus: 'clear',
          description: `Resgate: ${offer.title}`,
          metadata: { offerCode: offer.code },
          approvedAt: now,
        }),
      );
      await em
        .getRepository(RewardWallet)
        .createQueryBuilder()
        .update()
        .set({
          availablePoints: () => `availablePoints - ${Number(offer.pointsCost)}`,
          lifetimeRedeemedPoints: () => `lifetimeRedeemedPoints + ${Number(offer.pointsCost)}`,
        })
        .where('id = :id', { id: wallet.id })
        .execute();
      await repo.update(r.id, { debitTransactionId: debit.id });
      r.debitTransactionId = debit.id;
      await this.event(
        em,
        r.id,
        'requested',
        'patient',
        patientId,
        `Resgate solicitado: ${offer.title}`,
      );
      await this.event(
        em,
        r.id,
        'points_debited',
        'system',
        null,
        `${offer.pointsCost} pontos debitados`,
        {
          transactionId: debit.id,
        },
      );
      return r;
    });

    await this.issueWithProvider(redemption.id);
    const result = await this.redemptions.findOneByOrFail({ id: redemption.id });
    await this.safeAudit({
      action: AuditAction.CREATE,
      resourceType: AuditResourceType.COUPON_REDEMPTION,
      resourceId: redemption.id,
      patientId,
      success: result.status !== 'failed',
      metadata: { offerCode: offer.code, pointsCost: offer.pointsCost, status: result.status },
    });
    return this.view(result);
  }

  /**
   * Asks the provider for the voucher. Safe to call many times: the provider
   * returns the same order for the same Idempotency-Key (the redemption id).
   */
  async issueWithProvider(redemptionId: string, now = new Date()): Promise<void> {
    const r = await this.redemptions.findOneBy({ id: redemptionId });
    if (!r || r.status !== 'processing') return;
    const attempts = r.attempts + 1;
    await this.redemptions.update(r.id, {
      attempts,
      nextAttemptAt: new Date(now.getTime() + (RETRY_BACKOFF_MS[attempts - 1] ?? 60 * 60_000)),
    });
    try {
      const order = await this.provider.createOrder(
        {
          sku: r.providerSku,
          externalReference: r.id,
          customerReference: couponProviderCredentials().customerRef(r.patientId),
        },
        r.id,
      );
      await this.applyIssued(r, order);
    } catch (err) {
      const e =
        err instanceof CouponProviderError
          ? err
          : new CouponProviderError('transient', 'UNEXPECTED', (err as Error).message, null);
      if (e.kind === 'definitive') {
        await this.fail(
          r.id,
          e.code,
          FAILURE_MESSAGES[e.code] ?? 'Não foi possível emitir o cupom.',
        );
      } else if (attempts >= MAX_ISSUE_ATTEMPTS) {
        // Before giving up, make sure no order exists for this key.
        const existing = await this.provider.findOrderByReference(r.id).catch(() => undefined);
        if (existing) await this.applyIssued(r, existing);
        else if (existing === null) {
          await this.fail(r.id, e.code, 'O parceiro não respondeu. Seus pontos foram devolvidos.');
        }
      } else {
        await this.event(
          null,
          r.id,
          'issue_retry',
          'system',
          null,
          `Parceiro indisponível (${e.code}); nova tentativa agendada`,
          {
            attempt: attempts,
          },
        );
      }
    }
  }

  private async applyIssued(r: CouponRedemption, order: ProviderOrder): Promise<void> {
    const voucher = order.vouchers?.[0];
    if (order.status !== 'completed' || !voucher) {
      await this.fail(r.id, 'ORDER_FAILED', 'Não foi possível emitir o cupom.');
      return;
    }
    const res = await this.redemptions.update(
      { id: r.id, status: 'processing' },
      {
        status: 'issued',
        providerOrderId: order.id,
        providerVoucherId: voucher.id,
        code: voucher.code,
        pin: voucher.pin,
        issuedAt: new Date(),
        expiresAt: new Date(voucher.expiresAt),
        nextAttemptAt: null,
      },
    );
    if (!res.affected) return;
    await this.event(null, r.id, 'issued', 'provider', null, 'Cupom emitido pelo parceiro', {
      orderId: order.id,
      voucherId: voucher.id,
      expiresAt: voucher.expiresAt,
    });
    // A voucher already used/cancelled at the provider (e.g. reconciled late).
    if (voucher.status !== 'active') {
      await this.applyProviderStatus(r.id, voucher.status, {
        redeemedAt: voucher.redeemedAt,
      });
    }
  }

  /** processing → failed, points back. */
  private async fail(redemptionId: string, code: string, message: string): Promise<void> {
    const changed = await this.dataSource.transaction(async (em) => {
      const res = await em
        .getRepository(CouponRedemption)
        .update(
          { id: redemptionId, status: 'processing' },
          { status: 'failed', failureCode: code, failureMessage: message, nextAttemptAt: null },
        );
      if (!res.affected) return null;
      const r = await em.getRepository(CouponRedemption).findOneByOrFail({ id: redemptionId });
      await this.refund(em, r, 'Cupom não emitido');
      await this.event(em, r.id, 'failed', 'system', null, `Emissão falhou (${code})`);
      return r;
    });
    if (changed) {
      await this.safeAudit({
        action: AuditAction.UPDATE,
        resourceType: AuditResourceType.COUPON_REDEMPTION,
        resourceId: redemptionId,
        patientId: changed.patientId,
        success: false,
        reason: code,
        metadata: { operation: 'issue_failed_refunded', points: changed.pointsCost },
      });
    }
  }

  /** Refund inside an open transaction: linked reversal row, wallet, stock. */
  private async refund(em: EntityManager, r: CouponRedemption, why: string): Promise<void> {
    await em
      .getRepository(RewardWallet)
      .createQueryBuilder('w')
      .setLock('pessimistic_write')
      .where('w.id = :id', { id: r.walletId })
      .getOne();
    const txRepo = em.getRepository(PointsTransaction);
    const refund = await txRepo.save(
      txRepo.create({
        patientId: r.patientId,
        walletId: r.walletId,
        type: 'reversal',
        status: 'approved',
        points: r.pointsCost,
        eventType: 'coupon_refund',
        sourceEntityType: 'coupon_redemption',
        sourceEntityId: r.id,
        campaignId: null,
        idempotencyKey: `coupon-refund:${r.id}`,
        ruleVersion: null,
        ruleKind: null,
        periodDay: null,
        periodWeek: null,
        riskScore: 0,
        riskStatus: 'clear',
        description: `Pontos devolvidos: ${r.offerTitle}`,
        metadata: { reason: why },
        reversalOfTransactionId: r.debitTransactionId,
        approvedAt: new Date(),
      }),
    );
    if (r.debitTransactionId) {
      await txRepo.update({ id: r.debitTransactionId }, { status: 'reversed' });
    }
    await em
      .getRepository(RewardWallet)
      .createQueryBuilder()
      .update()
      .set({
        availablePoints: () => `availablePoints + ${Number(r.pointsCost)}`,
        lifetimeRedeemedPoints: () =>
          `GREATEST(lifetimeRedeemedPoints - ${Number(r.pointsCost)}, 0)`,
      })
      .where('id = :id', { id: r.walletId })
      .execute();
    await em
      .getRepository(RewardOffer)
      .createQueryBuilder()
      .update()
      .set({ issuedCount: () => 'GREATEST(issuedCount - 1, 0)' })
      .where('id = :id', { id: r.offerId })
      .execute();
    await em.getRepository(CouponRedemption).update(r.id, { refundTransactionId: refund.id });
    await this.event(em, r.id, 'refunded', 'system', null, `${r.pointsCost} pontos devolvidos`, {
      transactionId: refund.id,
    });
  }

  // ── Patient reads ───────────────────────────────────────────────────────────

  async listCoupons(patientId: string, now = new Date()): Promise<CouponView[]> {
    const list = await this.redemptions.find({
      where: { patientId },
      order: { createdAt: 'DESC' },
      take: 50,
    });
    for (const r of list) await this.expireLocally(r, now);
    return list.map((r) => this.view(r));
  }

  async getCoupon(patientId: string, id: string, now = new Date()): Promise<CouponView> {
    let r = await this.redemptions.findOneBy({ id, patientId });
    if (!r) throw new NotFoundException('Cupom não encontrado.');
    if (r.status === 'processing' && (!r.nextAttemptAt || r.nextAttemptAt <= now)) {
      await this.issueWithProvider(r.id, now);
      r = await this.redemptions.findOneByOrFail({ id });
    }
    await this.expireLocally(r, now);
    return this.view(r);
  }

  /** The provider's expiry webhook is the source of truth; this only keeps the UI honest meanwhile. */
  private async expireLocally(r: CouponRedemption, now: Date) {
    if (r.status === 'issued' && r.expiresAt && r.expiresAt <= now) {
      const res = await this.redemptions.update(
        { id: r.id, status: 'issued' },
        { status: 'expired' },
      );
      if (res.affected) {
        r.status = 'expired';
        await this.event(null, r.id, 'expired', 'system', null, 'Cupom venceu sem uso');
      }
    }
  }

  view(r: CouponRedemption): CouponView {
    const showSecret = r.status === 'issued';
    return {
      id: r.id,
      offerTitle: r.offerTitle,
      partnerName: r.partnerName,
      pointsCost: r.pointsCost,
      faceValueCents: r.faceValueCents,
      minPurchaseCents: r.minPurchaseCents,
      status: r.status,
      code: showSecret ? r.code : r.code ? `••••${r.code.slice(-4)}` : null,
      pin: showSecret ? r.pin : null,
      issuedAt: r.issuedAt,
      expiresAt: r.expiresAt,
      redeemedAt: r.redeemedAt,
      redeemedMerchant: r.redeemedMerchant,
      createdAt: r.createdAt,
      failureMessage: r.status === 'failed' ? r.failureMessage : null,
      simulated: this.provider.isSandbox,
    };
  }

  // ── Sandbox: simulate a store using the coupon ──────────────────────────────

  async simulateUse(patientId: string, id: string): Promise<CouponView> {
    if (!this.provider.isSandbox)
      throw new ForbiddenException('Disponível apenas no ambiente de testes.');
    const r = await this.redemptions.findOneBy({ id, patientId });
    if (!r) throw new NotFoundException('Cupom não encontrado.');
    if (r.status !== 'issued' || !r.code || !r.pin) {
      throw new ConflictException('Este cupom não pode mais ser usado.');
    }
    try {
      await this.provider.merchantRedeem(
        {
          code: r.code,
          pin: r.pin,
          merchantId: 'loja-demo-001',
          merchantName: `${r.partnerName} — loja de demonstração`,
          purchaseAmountCents: Math.max(r.minPurchaseCents ?? 0, r.faceValueCents * 5),
        },
        r.id,
      );
    } catch (err) {
      if (err instanceof CouponProviderError) {
        throw new ConflictException({ code: err.code, message: 'A loja recusou o cupom.' });
      }
      throw err;
    }
    // The provider confirms by webhook (async), like in real life. Wait briefly for it.
    for (let i = 0; i < 20; i++) {
      const fresh = await this.redemptions.findOneByOrFail({ id });
      if (fresh.status !== 'issued') return this.view(fresh);
      await new Promise((res) => setTimeout(res, 250));
    }
    return this.view(await this.redemptions.findOneByOrFail({ id }));
  }

  // ── Webhooks ────────────────────────────────────────────────────────────────

  async handleWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    eventIdHeader: string | undefined,
  ): Promise<{ received: true; duplicate?: boolean }> {
    const path = '/coupons/webhooks/provider';
    const raw = rawBody?.toString('utf8') ?? '';
    const { webhookSecret } = couponProviderCredentials();
    if (!raw || !verifyWebhookSignature(signature, raw, webhookSecret)) {
      await this.provider.logInbound({
        path,
        success: false,
        errorCode: 'INVALID_SIGNATURE',
        redemptionId: null,
        eventId: eventIdHeader ?? null,
        payload: null,
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }
    let payload: any;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new BadRequestException('Invalid JSON');
    }
    const eventId = String(payload?.id ?? eventIdHeader ?? '');
    const type = String(payload?.type ?? '');
    const data = payload?.data ?? {};
    if (!eventId || !type) throw new BadRequestException('Missing event id/type');

    const r = data.externalReference
      ? await this.redemptions.findOneBy({ id: String(data.externalReference) })
      : data.voucherId
        ? await this.redemptions.findOneBy({ providerVoucherId: String(data.voucherId) })
        : null;
    const match = r && (!r.providerVoucherId || r.providerVoucherId === data.voucherId) ? r : null;

    try {
      await this.dataSource.transaction(async (em) => {
        await em.getRepository(CouponWebhookEvent).insert({
          provider: this.provider.provider,
          providerEventId: eventId,
          type,
          redemptionId: match?.id ?? null,
          status: 'received',
          payload: data,
        });
        let status: 'processed' | 'ignored' = 'ignored';
        if (match) {
          // Voucher info may arrive before our issue call returned: apply it first.
          if (match.status === 'processing') {
            throw new ConflictException('Redemption still processing; retry later');
          }
          const target =
            type === 'voucher.redeemed'
              ? 'redeemed'
              : type === 'voucher.expired'
                ? 'expired'
                : type === 'voucher.cancelled'
                  ? 'cancelled'
                  : null;
          if (target) {
            const applied = await this.applyProviderStatus(
              match.id,
              target,
              {
                redeemedAt: data.redeemedAt ?? null,
                merchant: data.merchant?.name ?? null,
                eventId,
              },
              em,
            );
            status = applied ? 'processed' : 'ignored';
          }
        }
        await em
          .getRepository(CouponWebhookEvent)
          .update({ providerEventId: eventId }, { status, processedAt: new Date() });
      });
    } catch (err) {
      if (isDuplicateKey(err)) {
        await this.provider.logInbound({
          path,
          success: true,
          errorCode: 'DUPLICATE_EVENT',
          redemptionId: match?.id ?? null,
          eventId,
          payload,
        });
        return { received: true, duplicate: true };
      }
      await this.provider.logInbound({
        path,
        success: false,
        errorCode: err instanceof ConflictException ? 'NOT_READY' : 'PROCESSING_ERROR',
        redemptionId: match?.id ?? null,
        eventId,
        payload,
      });
      throw err; // non-2xx → the provider retries later
    }
    await this.provider.logInbound({
      path,
      success: true,
      errorCode: null,
      redemptionId: match?.id ?? null,
      eventId,
      payload,
    });
    return { received: true };
  }

  /**
   * issued → redeemed | expired | cancelled. A provider-side cancellation
   * refunds the points (the patient never got to use it); expiry does not.
   */
  private async applyProviderStatus(
    redemptionId: string,
    target: 'redeemed' | 'expired' | 'cancelled' | 'active',
    info: { redeemedAt?: string | null; merchant?: string | null; eventId?: string },
    em?: EntityManager,
  ): Promise<boolean> {
    if (target === 'active') return false;
    const run = async (m: EntityManager) => {
      const repo = m.getRepository(CouponRedemption);
      const from: CouponRedemptionStatus[] =
        target === 'redeemed' ? ['issued', 'expired'] : ['issued'];
      const now = new Date();
      const patch: Partial<CouponRedemption> =
        target === 'redeemed'
          ? {
              status: 'redeemed',
              redeemedAt: info.redeemedAt ? new Date(info.redeemedAt) : now,
              redeemedMerchant: info.merchant?.slice(0, 120) ?? null,
            }
          : target === 'expired'
            ? { status: 'expired' }
            : { status: 'cancelled', cancelledAt: now };
      const res = await repo.update({ id: redemptionId, status: In(from) }, patch);
      if (!res.affected) return false;
      const r = await repo.findOneByOrFail({ id: redemptionId });
      const messages = {
        redeemed: `Cupom usado${info.merchant ? ` em ${info.merchant}` : ''}`,
        expired: 'Cupom venceu sem uso',
        cancelled: 'Cupom cancelado pelo parceiro',
      };
      await this.event(m, r.id, target, 'provider', null, messages[target], {
        eventId: info.eventId ?? null,
      });
      if (target === 'cancelled' && !r.refundTransactionId) {
        await this.refund(m, r, 'Cupom cancelado pelo parceiro');
      }
      return true;
    };
    return em ? run(em) : this.dataSource.transaction(run);
  }

  // ── Reconciliation ──────────────────────────────────────────────────────────

  /** Retries coupons stuck in `processing` (timeouts, provider outages). */
  @Interval('coupon-reconcile', 30_000)
  async reconcileDue(now = new Date()): Promise<void> {
    try {
      const due = await this.redemptions.find({
        where: { status: 'processing', nextAttemptAt: LessThanOrEqual(now) },
        take: 20,
      });
      for (const r of due) await this.issueWithProvider(r.id, now);
    } catch (err) {
      this.logger.warn(`reconcile failed: ${(err as Error).message}`);
    }
  }

  // ── Backoffice ──────────────────────────────────────────────────────────────

  /** Voids an unused coupon at the provider and refunds the points. */
  async adminCancel(id: string, actorId: string, reason: string): Promise<CouponView> {
    const r = await this.redemptions.findOneBy({ id });
    if (!r) throw new NotFoundException('Resgate não encontrado.');
    if (r.status !== 'issued' || !r.providerVoucherId) {
      throw new ConflictException(
        `Só cupons emitidos e não usados podem ser cancelados (atual: ${r.status}).`,
      );
    }
    try {
      await this.provider.cancelVoucher(r.providerVoucherId, r.id);
    } catch (err) {
      if (err instanceof CouponProviderError && err.kind === 'definitive') {
        await this.adminReconcile(id);
        throw new ConflictException(`O parceiro recusou o cancelamento (${err.code}).`);
      }
      throw err;
    }
    await this.dataSource.transaction(async (em) => {
      const res = await em
        .getRepository(CouponRedemption)
        .update({ id, status: 'issued' }, { status: 'cancelled', cancelledAt: new Date() });
      if (!res.affected) return;
      const fresh = await em.getRepository(CouponRedemption).findOneByOrFail({ id });
      await this.event(
        em,
        id,
        'cancelled',
        'backoffice',
        actorId,
        `Cancelado pela equipe: ${reason}`.slice(0, 255),
      );
      if (!fresh.refundTransactionId) await this.refund(em, fresh, reason);
    });
    await this.safeAudit({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.COUPON_REDEMPTION,
      resourceId: id,
      patientId: r.patientId,
      success: true,
      reason,
      metadata: { operation: 'cancel_refund', points: r.pointsCost, actorId },
    });
    return this.view(await this.redemptions.findOneByOrFail({ id }));
  }

  /** Pulls the provider's view of the order and applies it. */
  async adminReconcile(id: string): Promise<CouponView> {
    const r = await this.redemptions.findOneBy({ id });
    if (!r) throw new NotFoundException('Resgate não encontrado.');
    if (r.status === 'processing') {
      await this.issueWithProvider(id);
    } else if (r.status !== 'failed') {
      const order = await this.provider.findOrderByReference(r.id);
      const voucher = order?.vouchers?.[0];
      if (voucher && voucher.status !== 'active') {
        await this.applyProviderStatus(id, voucher.status, { redeemedAt: voucher.redeemedAt });
      }
    }
    return this.view(await this.redemptions.findOneByOrFail({ id }));
  }

  // ── helpers ─────────────────────────────────────────────────────────────────

  /**
   * Audit must never break a money flow that already committed (points
   * debited/refunded). The coupon timeline + ledger remain the record; a
   * failed audit write is logged loudly instead.
   */
  private async safeAudit(input: Parameters<AuditService['record']>[0]) {
    try {
      await this.audit.record(input);
    } catch (err) {
      this.logger.error(`audit write failed (${input.resourceId}): ${(err as Error).message}`);
    }
  }

  private async event(
    em: EntityManager | null,
    redemptionId: string,
    type: string,
    actor: CouponRedemptionEvent['actor'],
    actorId: string | null,
    message: string,
    data: Record<string, unknown> | null = null,
  ) {
    const repo = em ? em.getRepository(CouponRedemptionEvent) : this.events;
    await repo.insert({ redemptionId, type, actor, actorId, message: message.slice(0, 255), data });
  }
}

/** Pure: whether the patient can redeem an offer now, and why not. */
export function offerView(
  o: RewardOffer,
  ctx: {
    available: number;
    suspended: boolean;
    eligible: boolean;
    recentForOffer: number;
    today: number;
  },
): OfferView {
  const outOfStock = o.stockLimit !== null && o.issuedCount >= o.stockLimit;
  const blockedReason: OfferBlockReason | null = !ctx.eligible
    ? 'not_eligible'
    : ctx.suspended
      ? 'suspended'
      : outOfStock
        ? 'out_of_stock'
        : ctx.recentForOffer >= o.maxPerUserPer30Days
          ? 'limit_reached'
          : ctx.today >= MAX_REDEMPTIONS_PER_DAY
            ? 'daily_limit'
            : ctx.available < o.pointsCost
              ? 'insufficient_points'
              : null;
  return {
    id: o.id,
    code: o.code,
    title: o.title,
    description: o.description,
    partnerName: o.partnerName,
    category: o.category,
    pointsCost: o.pointsCost,
    faceValueCents: o.faceValueCents,
    minPurchaseCents: o.minPurchaseCents,
    validityDays: o.validityDays,
    terms: o.terms,
    canRedeem: blockedReason === null,
    blockedReason,
    missingPoints: Math.max(o.pointsCost - ctx.available, 0),
  };
}
