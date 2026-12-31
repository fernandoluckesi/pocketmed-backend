import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { DataSource, LessThanOrEqual, Repository } from 'typeorm';
import { couponProviderCredentials, signWebhook } from '../common/coupon-provider-credentials';
import { SandboxOrder } from './entities/sandbox-order.entity';
import { SandboxProduct } from './entities/sandbox-product.entity';
import { SandboxVoucher } from './entities/sandbox-voucher.entity';
import { SandboxWebhookDelivery } from './entities/sandbox-webhook-delivery.entity';
import { SandboxCreateOrderDto, SandboxMerchantRedeemDto } from './sandbox.dto';
import { SandboxError } from './sandbox.errors';

/** The one client registered in the sandbox (Hispora). */
export const SANDBOX_CLIENT_ID = 'cli_hispora';
const RATE_LIMIT_PER_MIN = 120;
/** Webhook retry backoff (after attempt n). */
const BACKOFF_MS = [10_000, 60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
const MAX_DELIVERY_ATTEMPTS = BACKOFF_MS.length + 1;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

const isDuplicateKey = (err: any) =>
  err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062 || /duplicate/i.test(String(err?.message));

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

function voucherCode(): string {
  const pick = (n: number) =>
    Array.from({ length: n }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `SBX-${pick(4)}-${pick(4)}`;
}

/**
 * SANDBOX COUPON PROVIDER — simulates an external voucher provider the way
 * they usually work, so the Hispora integration can be built and tested end to
 * end before a real partner exists:
 *
 * - API key auth (Bearer), per-client rate limit (429 + Retry-After);
 * - catalog of products (SKU) with stock and validity;
 * - order creation with mandatory Idempotency-Key (replay returns the same
 *   order; same key + different body = 422);
 * - voucher = code + PIN, expiry, min purchase; cancel (void) while unused;
 * - merchant POS endpoint to redeem a voucher at a store;
 * - signed webhooks (HMAC-SHA256, timestamped) with retries and backoff:
 *   voucher.redeemed, voucher.expired, voucher.cancelled;
 * - optional chaos (latency / random 503) via env, to exercise retries.
 *
 * It owns its own tables (sandbox_cp_*) and Hispora only talks to it over
 * HTTP, exactly as it would with a real provider. Replacing it = pointing
 * COUPON_PROVIDER_BASE_URL/API key at the real partner and adapting the client.
 */
@Injectable()
export class SandboxProviderService {
  private readonly logger = new Logger('CouponProviderSandbox');
  private readonly rate = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(SandboxProduct) private readonly products: Repository<SandboxProduct>,
    @InjectRepository(SandboxOrder) private readonly orders: Repository<SandboxOrder>,
    @InjectRepository(SandboxVoucher) private readonly vouchers: Repository<SandboxVoucher>,
    @InjectRepository(SandboxWebhookDelivery)
    private readonly deliveries: Repository<SandboxWebhookDelivery>,
  ) {}

  // ── Auth, rate limit, chaos ─────────────────────────────────────────────────

  authenticateClient(authorization?: string): string {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!token || !safeEqual(token, couponProviderCredentials().apiKey)) {
      throw new SandboxError(401, 'UNAUTHORIZED', 'Invalid or missing API key.');
    }
    this.checkRate(SANDBOX_CLIENT_ID);
    return SANDBOX_CLIENT_ID;
  }

  authenticateMerchant(key?: string): void {
    if (!key || !safeEqual(key, couponProviderCredentials().merchantKey)) {
      throw new SandboxError(401, 'UNAUTHORIZED', 'Invalid merchant key.');
    }
  }

  private checkRate(clientId: string, now = Date.now()) {
    const slot = this.rate.get(clientId);
    if (!slot || now - slot.windowStart >= 60_000) {
      this.rate.set(clientId, { windowStart: now, count: 1 });
      return;
    }
    slot.count += 1;
    if (slot.count > RATE_LIMIT_PER_MIN) {
      throw new SandboxError(429, 'RATE_LIMITED', 'Too many requests. Retry after 60 seconds.');
    }
  }

  async chaos(): Promise<void> {
    const latency = Number(process.env.COUPON_SANDBOX_LATENCY_MS || 0);
    if (latency > 0) await new Promise((r) => setTimeout(r, latency));
    const failureRate = Number(process.env.COUPON_SANDBOX_FAILURE_RATE || 0);
    if (failureRate > 0 && Math.random() < failureRate) {
      throw new SandboxError(503, 'SERVICE_UNAVAILABLE', 'Temporary failure. Please retry.');
    }
  }

  // ── Catalog ─────────────────────────────────────────────────────────────────

  async catalog() {
    const list = await this.products.find({ where: { active: true }, order: { sku: 'ASC' } });
    return {
      data: list.map((p) => ({
        sku: p.sku,
        name: p.name,
        merchant: p.merchantName,
        faceValue: { amountCents: p.faceValueCents, currency: p.currency },
        minPurchaseCents: p.minPurchaseCents,
        validityDays: p.validityDays,
        available: p.stock > 0,
        stock: p.stock,
      })),
    };
  }

  // ── Orders ──────────────────────────────────────────────────────────────────

  async createOrder(
    clientId: string,
    idempotencyKey: string | undefined,
    body: SandboxCreateOrderDto,
  ): Promise<{ replayed: boolean; order: ReturnType<SandboxProviderService['orderView']> }> {
    if (!idempotencyKey || idempotencyKey.length > 100) {
      throw new SandboxError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header is required.',
      );
    }
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          sku: body.sku,
          externalReference: body.externalReference ?? null,
          customerReference: body.customerReference ?? null,
        }),
      )
      .digest('hex');

    const replay = await this.findReplay(clientId, idempotencyKey, requestHash);
    if (replay) return { replayed: true, order: replay };

    try {
      const order = await this.dataSource.transaction(async (em) => {
        const product = await em
          .getRepository(SandboxProduct)
          .createQueryBuilder('p')
          .setLock('pessimistic_write')
          .where('p.sku = :sku', { sku: body.sku })
          .getOne();
        if (!product) throw new SandboxError(404, 'PRODUCT_NOT_FOUND', `Unknown SKU ${body.sku}.`);
        if (!product.active) {
          throw new SandboxError(422, 'PRODUCT_UNAVAILABLE', 'This product is not available.');
        }
        if (product.stock <= 0) {
          throw new SandboxError(409, 'OUT_OF_STOCK', 'This product is out of stock.');
        }
        await em
          .getRepository(SandboxProduct)
          .update({ sku: product.sku }, { stock: product.stock - 1 });

        const saved = await em.getRepository(SandboxOrder).save(
          em.getRepository(SandboxOrder).create({
            id: newId('ord'),
            clientId,
            idempotencyKey,
            requestHash,
            externalReference: body.externalReference ?? null,
            customerReference: body.customerReference ?? null,
            sku: product.sku,
            status: 'completed',
            amountCents: product.faceValueCents,
          }),
        );
        const voucher = await em.getRepository(SandboxVoucher).save(
          em.getRepository(SandboxVoucher).create({
            id: newId('vch'),
            orderId: saved.id,
            clientId,
            sku: product.sku,
            code: voucherCode(),
            pin: String(randomInt(0, 10_000)).padStart(4, '0'),
            faceValueCents: product.faceValueCents,
            minPurchaseCents: product.minPurchaseCents,
            status: 'active',
            expiresAt: new Date(Date.now() + product.validityDays * 24 * 60 * 60 * 1000),
          }),
        );
        return this.orderView(saved, voucher);
      });
      return { replayed: false, order };
    } catch (err) {
      // Two identical requests raced: the loser replays the winner's order.
      if (isDuplicateKey(err)) {
        const winner = await this.findReplay(clientId, idempotencyKey, requestHash);
        if (winner) return { replayed: true, order: winner };
      }
      throw err;
    }
  }

  private async findReplay(clientId: string, idempotencyKey: string, requestHash: string) {
    const existing = await this.orders.findOne({ where: { clientId, idempotencyKey } });
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new SandboxError(
        422,
        'IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was already used with a different request body.',
      );
    }
    const voucher = await this.vouchers.findOne({ where: { orderId: existing.id } });
    return this.orderView(existing, voucher);
  }

  async getOrder(clientId: string, id: string) {
    const order = await this.orders.findOne({ where: { id, clientId } });
    if (!order) throw new SandboxError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const voucher = await this.vouchers.findOne({ where: { orderId: order.id } });
    return this.orderView(order, voucher);
  }

  async searchOrders(clientId: string, externalReference?: string) {
    if (!externalReference) {
      throw new SandboxError(400, 'FILTER_REQUIRED', 'externalReference is required.');
    }
    const list = await this.orders.find({
      where: { clientId, externalReference },
      order: { createdAt: 'DESC' },
      take: 10,
    });
    const data = [];
    for (const order of list) {
      const voucher = await this.vouchers.findOne({ where: { orderId: order.id } });
      data.push(this.orderView(order, voucher));
    }
    return { data };
  }

  orderView(order: SandboxOrder, voucher: SandboxVoucher | null) {
    return {
      id: order.id,
      status: order.status,
      sku: order.sku,
      externalReference: order.externalReference,
      amount: { amountCents: order.amountCents, currency: 'BRL' },
      createdAt: order.createdAt,
      vouchers: voucher ? [this.voucherView(voucher)] : [],
    };
  }

  voucherView(v: SandboxVoucher) {
    return {
      id: v.id,
      orderId: v.orderId,
      code: v.code,
      pin: v.pin,
      status: v.status,
      faceValue: { amountCents: v.faceValueCents, currency: 'BRL' },
      minPurchaseCents: v.minPurchaseCents,
      expiresAt: v.expiresAt,
      redeemedAt: v.redeemedAt,
      cancelledAt: v.cancelledAt,
    };
  }

  // ── Vouchers ────────────────────────────────────────────────────────────────

  async getVoucher(clientId: string, id: string) {
    const voucher = await this.vouchers.findOne({ where: { id, clientId } });
    if (!voucher) throw new SandboxError(404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
    return this.voucherView(voucher);
  }

  /** Void an unused voucher (stock goes back to the product). */
  async cancelVoucher(clientId: string, id: string) {
    const voucher = await this.vouchers.findOne({ where: { id, clientId } });
    if (!voucher) throw new SandboxError(404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
    if (voucher.status === 'cancelled') return this.voucherView(voucher);
    if (voucher.status !== 'active') {
      throw new SandboxError(409, 'VOUCHER_NOT_CANCELLABLE', `Voucher is ${voucher.status}.`);
    }
    const now = new Date();
    const res = await this.vouchers.update(
      { id, status: 'active' },
      { status: 'cancelled', cancelledAt: now },
    );
    if (!res.affected) throw new SandboxError(409, 'VOUCHER_NOT_CANCELLABLE', 'Voucher changed.');
    await this.products.increment({ sku: voucher.sku }, 'stock', 1);
    const updated = await this.vouchers.findOneByOrFail({ id });
    await this.emit(clientId, 'voucher.cancelled', updated);
    return this.voucherView(updated);
  }

  /** Merchant POS: a store accepts the voucher at checkout. */
  async merchantRedeem(body: SandboxMerchantRedeemDto) {
    const voucher = await this.vouchers.findOne({ where: { code: body.code.toUpperCase() } });
    if (!voucher) throw new SandboxError(404, 'VOUCHER_NOT_FOUND', 'Voucher not found.');
    if (!safeEqual(voucher.pin, body.pin)) {
      throw new SandboxError(422, 'INVALID_PIN', 'Invalid PIN.');
    }
    const now = new Date();
    if (voucher.status === 'active' && voucher.expiresAt.getTime() <= now.getTime()) {
      await this.expire(voucher);
      throw new SandboxError(410, 'VOUCHER_EXPIRED', 'Voucher expired.');
    }
    if (voucher.status === 'redeemed') {
      throw new SandboxError(409, 'VOUCHER_ALREADY_REDEEMED', 'Voucher already redeemed.');
    }
    if (voucher.status === 'expired') throw new SandboxError(410, 'VOUCHER_EXPIRED', 'Expired.');
    if (voucher.status === 'cancelled') {
      throw new SandboxError(409, 'VOUCHER_CANCELLED', 'Voucher cancelled.');
    }
    if (voucher.minPurchaseCents && body.purchaseAmountCents < voucher.minPurchaseCents) {
      throw new SandboxError(422, 'MIN_PURCHASE_NOT_MET', 'Purchase below the minimum amount.');
    }
    const res = await this.vouchers.update(
      { id: voucher.id, status: 'active' },
      {
        status: 'redeemed',
        redeemedAt: now,
        redeemedMerchantId: body.merchantId,
        purchaseAmountCents: body.purchaseAmountCents,
      },
    );
    if (!res.affected) {
      throw new SandboxError(409, 'VOUCHER_ALREADY_REDEEMED', 'Voucher already redeemed.');
    }
    const updated = await this.vouchers.findOneByOrFail({ id: voucher.id });
    await this.emit(voucher.clientId, 'voucher.redeemed', updated, {
      merchant: { id: body.merchantId, name: body.merchantName ?? body.merchantId },
      purchaseAmountCents: body.purchaseAmountCents,
      discountCents: voucher.faceValueCents,
    });
    return {
      voucherId: voucher.id,
      status: 'redeemed',
      discountCents: voucher.faceValueCents,
      redeemedAt: now,
    };
  }

  private async expire(voucher: SandboxVoucher) {
    const res = await this.vouchers.update(
      { id: voucher.id, status: 'active' },
      { status: 'expired' },
    );
    if (res.affected) {
      await this.emit(voucher.clientId, 'voucher.expired', { ...voucher, status: 'expired' });
    }
  }

  @Interval('coupon-sandbox-expire', 60_000)
  async expireSweep(): Promise<void> {
    try {
      const due = await this.vouchers.find({
        where: { status: 'active', expiresAt: LessThanOrEqual(new Date()) },
        take: 100,
      });
      for (const v of due) await this.expire(v);
    } catch (err) {
      this.logger.warn(`expire sweep failed: ${(err as Error).message}`);
    }
  }

  // ── Webhooks ────────────────────────────────────────────────────────────────

  private async emit(
    clientId: string,
    type: string,
    voucher: SandboxVoucher,
    extra: Record<string, unknown> = {},
  ) {
    const order = await this.orders.findOne({ where: { id: voucher.orderId } });
    const id = newId('evt');
    await this.deliveries.save(
      this.deliveries.create({
        id,
        clientId,
        type,
        status: 'pending',
        // 1s in the past: MySQL DATETIME rounds milliseconds (possibly up), which
        // would make the immediate attempt below see the row as "not due yet".
        nextAttemptAt: new Date(Date.now() - 1000),
        payload: {
          id,
          type,
          createdAt: new Date().toISOString(),
          data: {
            voucherId: voucher.id,
            orderId: voucher.orderId,
            externalReference: order?.externalReference ?? null,
            status: voucher.status,
            redeemedAt: voucher.redeemedAt ?? null,
            ...extra,
          },
        },
      }),
    );
    setImmediate(() => void this.deliver(id));
  }

  /** One delivery attempt. A row is "claimed" atomically so two workers never double-send. */
  async deliver(id: string): Promise<void> {
    const now = new Date();
    const claim = await this.deliveries
      .createQueryBuilder()
      .update()
      .set({ nextAttemptAt: new Date(now.getTime() + 60_000) })
      .where('id = :id AND status = :status AND nextAttemptAt <= :now', {
        id,
        status: 'pending',
        now,
      })
      .execute();
    if (!claim.affected) return;
    const delivery = await this.deliveries.findOneByOrFail({ id });
    const { webhookUrl, webhookSecret } = couponProviderCredentials();
    const raw = JSON.stringify(delivery.payload);
    const timestamp = Math.floor(Date.now() / 1000);
    let statusCode: number | null = null;
    let error: string | null = null;
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'CouponProviderSandbox-Webhooks/1.0',
          'X-Sandbox-Event-Id': delivery.id,
          'X-Sandbox-Signature': signWebhook(webhookSecret, raw, timestamp),
        },
        body: raw,
        signal: AbortSignal.timeout(5_000),
      });
      statusCode = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message.slice(0, 250);
    }
    const attempts = delivery.attempts + 1;
    if (!error) {
      await this.deliveries.update(id, {
        status: 'delivered',
        attempts,
        lastStatusCode: statusCode,
        lastError: null,
        deliveredAt: new Date(),
        nextAttemptAt: null,
      });
      return;
    }
    const giveUp = attempts >= MAX_DELIVERY_ATTEMPTS;
    await this.deliveries.update(id, {
      status: giveUp ? 'failed' : 'pending',
      attempts,
      lastStatusCode: statusCode,
      lastError: error,
      nextAttemptAt: giveUp ? null : new Date(Date.now() + BACKOFF_MS[attempts - 1]),
    });
    this.logger.warn(`webhook ${delivery.type} ${id} attempt ${attempts} failed: ${error}`);
  }

  @Interval('coupon-sandbox-webhooks', 15_000)
  async retryDueDeliveries(): Promise<void> {
    try {
      const due = await this.deliveries.find({
        where: { status: 'pending', nextAttemptAt: LessThanOrEqual(new Date()) },
        take: 20,
      });
      for (const d of due) await this.deliver(d.id);
    } catch (err) {
      this.logger.warn(`webhook retry failed: ${(err as Error).message}`);
    }
  }
}
