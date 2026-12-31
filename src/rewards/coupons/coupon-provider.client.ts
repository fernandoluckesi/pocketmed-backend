import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { couponProviderCredentials } from '../../common/coupon-provider-credentials';
import { CouponProviderLog } from '../../entities/coupon-provider-log.entity';

const TIMEOUT_MS = 8_000;

export interface ProviderVoucher {
  id: string;
  orderId: string;
  code: string;
  pin: string;
  status: 'active' | 'redeemed' | 'expired' | 'cancelled';
  faceValue: { amountCents: number; currency: string };
  minPurchaseCents: number | null;
  expiresAt: string;
  redeemedAt: string | null;
}

export interface ProviderOrder {
  id: string;
  status: 'completed' | 'failed';
  sku: string;
  externalReference: string | null;
  vouchers: ProviderVoucher[];
}

/**
 * definitive = the provider refused the request (won't change on retry: out of
 * stock, unknown SKU, idempotency conflict…) → refund points.
 * transient  = timeout, network, 5xx, 429 → keep processing and retry with the
 * same Idempotency-Key (the provider guarantees at most one order per key).
 */
export class CouponProviderError extends Error {
  constructor(
    readonly kind: 'definitive' | 'transient',
    readonly code: string,
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** Masks voucher secrets before anything is logged. */
export function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'pin' && typeof v === 'string') out[k] = '****';
      else if (k === 'code' && typeof v === 'string') out[k] = `****${v.slice(-4)}`;
      else out[k] = sanitize(v);
    }
    return out;
  }
  return value;
}

interface CallOptions {
  body?: unknown;
  idempotencyKey?: string;
  redemptionId?: string | null;
  merchant?: boolean;
}

/**
 * Hispora's adapter for the coupon provider API. The only place that knows
 * the provider's URLs, headers and error format; every call is logged to
 * coupon_provider_logs (sanitized) for audit and support.
 */
@Injectable()
export class CouponProviderClient {
  private readonly logger = new Logger(CouponProviderClient.name);
  readonly provider = 'sandbox';

  constructor(
    @InjectRepository(CouponProviderLog) private readonly logs: Repository<CouponProviderLog>,
  ) {}

  get isSandbox(): boolean {
    return couponProviderCredentials().mode === 'sandbox';
  }

  createOrder(
    input: { sku: string; externalReference: string; customerReference: string },
    idempotencyKey: string,
  ): Promise<ProviderOrder> {
    return this.call<ProviderOrder>('POST', '/orders', {
      body: { ...input, quantity: 1 },
      idempotencyKey,
      redemptionId: input.externalReference,
    });
  }

  async findOrderByReference(externalReference: string): Promise<ProviderOrder | null> {
    const res = await this.call<{ data: ProviderOrder[] }>(
      'GET',
      `/orders?externalReference=${encodeURIComponent(externalReference)}`,
      { redemptionId: externalReference },
    );
    return res.data[0] ?? null;
  }

  cancelVoucher(voucherId: string, redemptionId: string): Promise<ProviderVoucher> {
    return this.call<ProviderVoucher>('POST', `/vouchers/${encodeURIComponent(voucherId)}/cancel`, {
      redemptionId,
    });
  }

  /** Sandbox only: plays the store's POS accepting the voucher. */
  merchantRedeem(
    input: {
      code: string;
      pin: string;
      merchantId: string;
      merchantName: string;
      purchaseAmountCents: number;
    },
    redemptionId: string,
  ): Promise<{ voucherId: string; status: string; discountCents: number }> {
    return this.call('POST', '/merchant/redemptions', {
      body: input,
      redemptionId,
      merchant: true,
    });
  }

  private async call<T>(method: string, path: string, opts: CallOptions): Promise<T> {
    const creds = couponProviderCredentials();
    const started = Date.now();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'Hispora-Benefits/1.0',
    };
    if (opts.merchant) headers['X-Merchant-Key'] = creds.merchantKey;
    else headers.Authorization = `Bearer ${creds.apiKey}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

    let status: number | null = null;
    let json: any = null;
    let requestId: string | null = null;
    try {
      const res = await fetch(`${creds.baseUrl}${path}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      requestId = res.headers.get('x-request-id');
      const text = await res.text();
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text.slice(0, 500) };
      }
    } catch (err) {
      const timeout = (err as Error).name === 'TimeoutError';
      const code = timeout ? 'TIMEOUT' : 'NETWORK_ERROR';
      await this.log(method, path, opts, null, started, false, code, null, null);
      throw new CouponProviderError('transient', code, (err as Error).message, null);
    }

    const ok = status >= 200 && status < 300;
    const code = ok ? null : String(json?.error?.code ?? `HTTP_${status}`);
    await this.log(method, path, opts, status, started, ok, code, json, requestId);
    if (ok) return json as T;
    const transient = status >= 500 || status === 429 || status === 408;
    throw new CouponProviderError(
      transient ? 'transient' : 'definitive',
      code!,
      String(json?.error?.message ?? `Provider returned ${status}`),
      status,
    );
  }

  private async log(
    method: string,
    path: string,
    opts: CallOptions,
    statusCode: number | null,
    started: number,
    success: boolean,
    errorCode: string | null,
    response: unknown,
    providerRequestId: string | null,
  ) {
    try {
      await this.logs.insert({
        provider: this.provider,
        direction: 'outbound',
        method,
        path: path.slice(0, 255),
        statusCode,
        durationMs: Date.now() - started,
        success,
        errorCode,
        idempotencyKey: opts.idempotencyKey ?? null,
        redemptionId: opts.redemptionId ?? null,
        providerRequestId,
        requestBody: opts.body !== undefined ? sanitize(opts.body) : null,
        responseBody: response !== null ? sanitize(response) : null,
      });
    } catch (err) {
      this.logger.error(`provider log failed: ${(err as Error).message}`);
    }
  }

  /** Logs an inbound webhook (called by the webhook handler). */
  async logInbound(input: {
    path: string;
    success: boolean;
    errorCode: string | null;
    redemptionId: string | null;
    eventId: string | null;
    payload: unknown;
  }) {
    try {
      await this.logs.insert({
        provider: this.provider,
        direction: 'inbound',
        method: 'POST',
        path: input.path,
        statusCode: input.success ? 200 : 400,
        durationMs: 0,
        success: input.success,
        errorCode: input.errorCode,
        idempotencyKey: input.eventId,
        redemptionId: input.redemptionId,
        providerRequestId: input.eventId,
        requestBody: sanitize(input.payload),
        responseBody: null,
      });
    } catch (err) {
      this.logger.error(`provider log failed: ${(err as Error).message}`);
    }
  }
}
