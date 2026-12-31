import { signWebhook } from '../../common/coupon-provider-credentials';
import { RewardOffer } from '../../entities/reward-offer.entity';
import { sanitize } from './coupon-provider.client';
import { MAX_REDEMPTIONS_PER_DAY, offerView, verifyWebhookSignature } from './coupons.service';

const offer = (over: Partial<RewardOffer> = {}): RewardOffer =>
  ({
    id: 'o1',
    code: 'cupom-farmacia-5',
    title: 'R$ 5 de desconto na farmácia',
    description: null,
    partnerName: 'Farmácia Parceira (sandbox)',
    category: 'pharmacy',
    pointsCost: 400,
    faceValueCents: 500,
    minPurchaseCents: 2500,
    providerSku: 'SBX-FARMA-500',
    partnerFundedPercent: 70,
    stockLimit: 100,
    issuedCount: 0,
    maxPerUserPer30Days: 2,
    validityDays: 30,
    terms: null,
    active: true,
    sortOrder: 1,
    startsAt: null,
    endsAt: null,
    version: 1,
    ...over,
  }) as RewardOffer;

const ctx = { available: 500, suspended: false, eligible: true, recentForOffer: 0, today: 0 };

describe('offerView', () => {
  it('redeemable with enough points', () => {
    expect(offerView(offer(), ctx)).toMatchObject({
      canRedeem: true,
      blockedReason: null,
      missingPoints: 0,
    });
  });
  it('insufficient points shows how many are missing', () => {
    expect(offerView(offer(), { ...ctx, available: 150 })).toMatchObject({
      canRedeem: false,
      blockedReason: 'insufficient_points',
      missingPoints: 250,
    });
  });
  it('block reasons in priority order', () => {
    expect(offerView(offer(), { ...ctx, eligible: false }).blockedReason).toBe('not_eligible');
    expect(offerView(offer(), { ...ctx, suspended: true }).blockedReason).toBe('suspended');
    expect(offerView(offer({ issuedCount: 100 }), ctx).blockedReason).toBe('out_of_stock');
    expect(offerView(offer(), { ...ctx, recentForOffer: 2 }).blockedReason).toBe('limit_reached');
    expect(offerView(offer(), { ...ctx, today: MAX_REDEMPTIONS_PER_DAY }).blockedReason).toBe(
      'daily_limit',
    );
  });
  it('no stock limit = never out of stock', () => {
    expect(offerView(offer({ stockLimit: null, issuedCount: 9999 }), ctx).canRedeem).toBe(true);
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"voucher.redeemed"}';
  const now = 1_800_000_000;
  it('accepts a valid, fresh signature', () => {
    expect(verifyWebhookSignature(signWebhook(secret, body, now), body, secret, now + 10)).toBe(
      true,
    );
  });
  it('rejects a tampered body, wrong secret, stale timestamp or garbage', () => {
    const sig = signWebhook(secret, body, now);
    expect(verifyWebhookSignature(sig, body + ' ', secret, now)).toBe(false);
    expect(verifyWebhookSignature(sig, body, 'other', now)).toBe(false);
    expect(verifyWebhookSignature(sig, body, secret, now + 301)).toBe(false);
    expect(verifyWebhookSignature('t=abc,v1=00', body, secret, now)).toBe(false);
    expect(verifyWebhookSignature(undefined, body, secret, now)).toBe(false);
  });
});

describe('sanitize (provider logs)', () => {
  it('masks voucher code and PIN at any depth', () => {
    expect(
      sanitize({
        id: 'ord_1',
        vouchers: [{ code: 'SBX-ABCD-EF12', pin: '1234', status: 'active' }],
      }),
    ).toEqual({ id: 'ord_1', vouchers: [{ code: '****EF12', pin: '****', status: 'active' }] });
  });
});
