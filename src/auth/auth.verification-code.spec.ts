import { AuthService } from './auth.service';

/** Login/resend of an unverified account must not invalidate a code already e-mailed. */
describe('AuthService - emailVerificationCodeFor', () => {
  const service = Object.create(AuthService.prototype) as AuthService;
  const now = new Date('2026-12-31T12:00:00Z');

  it('keeps a still-valid code and renews its expiry', () => {
    const user = {
      verificationCode: '653769',
      verificationCodeExpiry: new Date('2026-12-31T12:05:00Z'),
    };
    expect(service.emailVerificationCodeFor(user, now)).toBe('653769');
    expect(user.verificationCodeExpiry).toEqual(new Date('2026-12-31T12:15:00Z'));
  });

  it('mints a new 6-digit code when there is none or it expired', () => {
    const none = { verificationCode: null, verificationCodeExpiry: null };
    expect(service.emailVerificationCodeFor(none, now)).toMatch(/^\d{6}$/);
    const expired = {
      verificationCode: '111111',
      verificationCodeExpiry: new Date('2026-12-31T11:59:59Z'),
    };
    const code = service.emailVerificationCodeFor(expired, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(expired.verificationCode).toBe(code);
    expect(expired.verificationCodeExpiry).toEqual(new Date('2026-12-31T12:15:00Z'));
  });

  it('two logins in a row send the same code', () => {
    const user = {
      verificationCode: null as string | null,
      verificationCodeExpiry: null as Date | null,
    };
    const first = service.emailVerificationCodeFor(user, now);
    const second = service.emailVerificationCodeFor(user, new Date('2026-12-31T12:03:00Z'));
    expect(second).toBe(first);
  });
});
