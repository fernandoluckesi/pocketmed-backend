import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Repository } from 'typeorm';
import { AuditAction, AuditResourceType } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { CouponProviderLog } from '../../entities/coupon-provider-log.entity';
import { CouponRedemptionEvent } from '../../entities/coupon-redemption-event.entity';
import { CouponRedemption } from '../../entities/coupon-redemption.entity';
import { CouponWebhookEvent } from '../../entities/coupon-webhook-event.entity';
import { RewardOffer } from '../../entities/reward-offer.entity';
import { ProviderLogsQueryDto, RedemptionsQueryDto, UpdateOfferDto } from './coupons.dto';

/** Backoffice: catalog, coupon lookup (timeline + provider logs) and cost report. */
@Injectable()
export class CouponsAdminService {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(RewardOffer) private readonly offers: Repository<RewardOffer>,
    @InjectRepository(CouponRedemption) private readonly redemptions: Repository<CouponRedemption>,
    @InjectRepository(CouponRedemptionEvent)
    private readonly events: Repository<CouponRedemptionEvent>,
    @InjectRepository(CouponProviderLog) private readonly logs: Repository<CouponProviderLog>,
    @InjectRepository(CouponWebhookEvent) private readonly webhooks: Repository<CouponWebhookEvent>,
  ) {}

  listOffers() {
    return this.offers.find({ order: { sortOrder: 'ASC', pointsCost: 'ASC' } });
  }

  async updateOffer(id: string, dto: UpdateOfferDto, actorId: string) {
    const offer = await this.offers.findOneBy({ id });
    if (!offer) throw new NotFoundException('Benefício não encontrado.');
    const { reason, ...patch } = dto;
    const changed: Record<string, { before?: unknown; after?: unknown }> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const key = k as keyof RewardOffer;
      if (offer[key] !== v) changed[k] = { before: offer[key], after: v };
      (offer as any)[key] = v;
    }
    offer.version += 1;
    const saved = await this.offers.save(offer);
    await this.audit.record({
      action: AuditAction.UPDATE,
      resourceType: AuditResourceType.REWARD_OFFER,
      resourceId: id,
      success: true,
      reason,
      changedFields: changed,
      metadata: { code: offer.code, version: offer.version, actorId },
    });
    return saved;
  }

  async listRedemptions(q: RedemptionsQueryDto) {
    const take = q.limit ?? 50;
    const page = q.page ?? 1;
    const where: FindOptionsWhere<CouponRedemption> = {};
    if (q.status) where.status = q.status as CouponRedemption['status'];
    if (q.patientId) where.patientId = q.patientId;
    const [items, total] = await this.redemptions.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take,
      skip: (page - 1) * take,
    });
    return { items: items.map(maskSecrets), total, page, limit: take };
  }

  async getRedemption(id: string) {
    const r = await this.redemptions.findOneBy({ id });
    if (!r) throw new NotFoundException('Resgate não encontrado.');
    const [events, providerLogs, webhooks] = await Promise.all([
      this.events.find({ where: { redemptionId: id }, order: { createdAt: 'ASC' } }),
      this.logs.find({ where: { redemptionId: id }, order: { createdAt: 'ASC' } }),
      this.webhooks.find({ where: { redemptionId: id }, order: { receivedAt: 'ASC' } }),
    ]);
    return { redemption: maskSecrets(r), events, providerLogs, webhooks };
  }

  async listProviderLogs(q: ProviderLogsQueryDto) {
    const take = q.limit ?? 50;
    const page = q.page ?? 1;
    const where: FindOptionsWhere<CouponProviderLog> = {};
    if (q.direction) where.direction = q.direction as 'outbound' | 'inbound';
    if (q.success) where.success = q.success === 'true';
    if (q.redemptionId) where.redemptionId = q.redemptionId;
    const [items, total] = await this.logs.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      take,
      skip: (page - 1) * take,
    });
    return { items, total, page, limit: take };
  }

  /** Coupon economics: issued vs used, points burned and what Hispora actually pays. */
  async report() {
    const byStatus: {
      status: string;
      count: string;
      points: string;
      face: string;
      cost: string;
    }[] = await this.redemptions
      .createQueryBuilder('r')
      .select('r.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(r.pointsCost), 0)', 'points')
      .addSelect('COALESCE(SUM(r.faceValueCents), 0)', 'face')
      .addSelect('COALESCE(SUM(r.hisporaCostCents), 0)', 'cost')
      .groupBy('r.status')
      .getRawMany();
    const get = (s: string) => byStatus.find((b) => b.status === s);
    const num = (v?: string) => Number(v ?? 0);
    const issuedLike = ['issued', 'redeemed', 'expired'];
    const issued = issuedLike.reduce((acc, s) => acc + num(get(s)?.count), 0);
    const redeemed = num(get('redeemed')?.count);
    const offers = await this.offers.find({ order: { sortOrder: 'ASC' } });
    return {
      byStatus: Object.fromEntries(
        byStatus.map((b) => [
          b.status,
          {
            count: num(b.count),
            points: num(b.points),
            faceValueCents: num(b.face),
            hisporaCostCents: num(b.cost),
          },
        ]),
      ),
      couponsIssued: issued,
      couponsRedeemed: redeemed,
      redemptionRate: issued ? Number((redeemed / issued).toFixed(3)) : 0,
      pointsSpent: issuedLike.reduce((acc, s) => acc + num(get(s)?.points), 0),
      discountDeliveredCents: num(get('redeemed')?.face),
      /** Hispora pays only for coupons actually used (partner share excluded). */
      hisporaCostCents: num(get('redeemed')?.cost),
      partnerFundedCents: num(get('redeemed')?.face) - num(get('redeemed')?.cost),
      stock: offers.map((o) => ({
        code: o.code,
        issuedCount: o.issuedCount,
        stockLimit: o.stockLimit,
        active: o.active,
      })),
    };
  }
}

function maskSecrets(r: CouponRedemption) {
  return {
    ...r,
    code: r.code ? `****${r.code.slice(-4)}` : null,
    pin: r.pin ? '****' : null,
  };
}
