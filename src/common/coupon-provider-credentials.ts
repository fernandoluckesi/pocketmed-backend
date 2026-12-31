import { createHmac } from 'crypto';

/**
 * Credentials shared between Hispora (the client) and the coupon provider
 * sandbox. With a real provider these come from its dashboard and live in env
 * vars on our side only. For the sandbox, when the env vars are absent they
 * are derived from JWT_SECRET (stable per environment, never hard-coded, never
 * sent to the app), so the simulator works without extra configuration.
 */
function derive(label: string): string {
  const base = process.env.JWT_SECRET || 'hispora-local-dev-only';
  return createHmac('sha256', base).update(`coupon-provider-sandbox:${label}`).digest('hex');
}

export function couponProviderCredentials() {
  const port = process.env.PORT || 3000;
  const self = `http://127.0.0.1:${port}`;
  return {
    /** 'sandbox' (simulated provider in this API) — the only mode for now. */
    mode: (process.env.COUPON_PROVIDER_MODE || 'sandbox') as 'sandbox',
    baseUrl: process.env.COUPON_PROVIDER_BASE_URL || `${self}/sandbox/coupon-provider/v1`,
    apiKey: process.env.COUPON_PROVIDER_API_KEY || `sk_sandbox_${derive('api-key').slice(0, 40)}`,
    webhookSecret:
      process.env.COUPON_PROVIDER_WEBHOOK_SECRET || `whsec_${derive('webhook').slice(0, 40)}`,
    /** Key of the simulated merchant POS (used only to simulate a store using a coupon). */
    merchantKey:
      process.env.COUPON_PROVIDER_MERCHANT_KEY || `mk_sandbox_${derive('merchant').slice(0, 32)}`,
    /** Where the provider delivers webhooks (registered in the provider dashboard). */
    webhookUrl: process.env.COUPON_PROVIDER_WEBHOOK_URL || `${self}/coupons/webhooks/provider`,
    /** Pseudonymous customer reference sent to the provider instead of any patient data. */
    customerRef: (patientId: string) => `cus_${derive(`customer:${patientId}`).slice(0, 24)}`,
  };
}

/** Provider webhook signature: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>`. */
export function signWebhook(secret: string, rawBody: string, timestamp: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}
