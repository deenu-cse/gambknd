import { createHmac, randomInt } from 'node:crypto';
import { env } from '../../config/env.js';
import { getRedis } from '../../config/redis.js';
import { randomToken, safeEqual, sha256 } from '../../utils/crypto.js';
import { AppError } from '../../utils/errors.js';
import { maskPhone, normalizePhone } from '../../utils/phone.js';
import { getSettings } from '../settings/settings.service.js';
import { sendWhatsApp, whatsappActive, whatsappPublicStatus, type WaResult, type WhatsAppPublicStatus } from './whatsapp.service.js';

export type OtpPurpose = 'login' | 'link';

export const OTP_TTL_SEC = 300;
export const OTP_RESEND_SEC = 30;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_PER_HOUR = 6;
const SIGNUP_TICKET_SEC = 15 * 60;

const keys = {
  otp: (purpose: OtpPurpose, phone: string) => `wa:otp:${purpose}:${phone}`,
  cooldown: (phone: string) => `wa:otp:cooldown:${phone}`,
  hourly: (phone: string) => `wa:otp:hourly:${phone}`,
  signup: (ticket: string) => `wa:signup:${sha256(ticket)}`,
};

/** Codes are stored as an HMAC: a Redis dump doesn't reveal live codes. */
const codeHash = (purpose: OtpPurpose, phone: string, code: string): string =>
  createHmac('sha256', env.JWT_ACCESS_SECRET).update(`${purpose}:${phone}:${code}`).digest('hex');

export function requirePhone(input: string): string {
  const phone = normalizePhone(input);
  if (!phone) throw new AppError('VALIDATION_ERROR', 'Enter a valid WhatsApp number', [{ path: 'phone', message: 'Enter a valid WhatsApp number with country code, e.g. +91 98765 43210' }]);
  return phone;
}

export interface OtpSent {
  /** Masked, e.g. "+91 98•••••210". */
  to: string;
  expiresInSec: number;
  resendInSec: number;
}

function unreachable(r: WaResult, pub: WhatsAppPublicStatus): AppError {
  const kind = r.error?.kind;
  if (kind === 'not_joined') {
    const how = pub.sandboxJoinCode && pub.number ? `First send "${pub.sandboxJoinCode}" to ${pub.number} on WhatsApp, then try again.` : 'First join our WhatsApp test number, then try again.';
    return new AppError('WHATSAPP_NOT_REACHABLE', how, { reason: 'not_joined', number: pub.number, joinCode: pub.sandboxJoinCode });
  }
  if (kind === 'bad_number') return new AppError('WHATSAPP_NOT_REACHABLE', 'This number is not on WhatsApp. Check it and try again.', { reason: 'not_on_whatsapp' });
  if (kind === 'window_closed' || r.status === 'skipped') {
    return new AppError('WHATSAPP_NOT_REACHABLE', `Send any message to ${pub.number ?? 'our WhatsApp number'} on WhatsApp first, then try again.`, { reason: 'window_closed', number: pub.number });
  }
  return new AppError('WHATSAPP_UNAVAILABLE', 'WhatsApp could not deliver the code. Try again in a minute.');
}

/**
 * Sends a 6-digit code to a WhatsApp number. One code per number every 30s, six an hour.
 * Delivery failures (sandbox not joined, not on WhatsApp) come back as errors the screen can show.
 */
export async function sendOtp(purpose: OtpPurpose, phone: string, opts: { userId?: string | null } = {}): Promise<OtpSent> {
  const s = await getSettings();
  if (!whatsappActive(s) || (purpose === 'login' && !s.whatsapp.loginOtp)) {
    throw new AppError('WHATSAPP_UNAVAILABLE', purpose === 'login' ? 'WhatsApp login is not available right now' : 'WhatsApp is not available right now');
  }
  const redis = getRedis();
  if (!(await redis.set(keys.cooldown(phone), '1', 'EX', OTP_RESEND_SEC, 'NX'))) {
    const wait = Math.max(1, await redis.ttl(keys.cooldown(phone)));
    throw new AppError('RATE_LIMITED', `Wait ${wait}s before asking for another code`, { retryAfterSec: wait });
  }
  const sent = await redis.incr(keys.hourly(phone));
  if (sent === 1) await redis.expire(keys.hourly(phone), 3600);
  if (sent > OTP_MAX_PER_HOUR) {
    throw new AppError('RATE_LIMITED', 'Too many codes for this number. Try again in an hour.', { retryAfterSec: Math.max(1, await redis.ttl(keys.hourly(phone))) });
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  // Stored before sending, so a fast reader can never type a code we don't know yet.
  await redis.set(keys.otp(purpose, phone), JSON.stringify({ h: codeHash(purpose, phone, code), a: 0 }), 'EX', OTP_TTL_SEC);
  let result: WaResult;
  try {
    result = await sendWhatsApp({ kind: 'otp', to: phone, userId: opts.userId ?? null, vars: { code } }, { waitForFailureMs: 4_000 });
  } catch {
    result = { status: 'failed', sid: null, error: null, skipped: null };
  }
  if (result.status === 'skipped' || result.status === 'failed' || result.status === 'undelivered') {
    // Nothing arrived: let them retry straight away (e.g. right after joining the sandbox).
    await redis.del(keys.otp(purpose, phone), keys.cooldown(phone));
    throw unreachable(result, whatsappPublicStatus(s));
  }
  return { to: maskPhone(phone), expiresInSec: OTP_TTL_SEC, resendInSec: OTP_RESEND_SEC };
}

/** Checks a code once. Five wrong tries burn it. A right code works exactly once. */
export async function checkOtp(purpose: OtpPurpose, phone: string, code: string): Promise<void> {
  const redis = getRedis();
  const key = keys.otp(purpose, phone);
  const raw = await redis.get(key);
  if (!raw) throw new AppError('OTP_EXPIRED', 'This code has expired. Ask for a new one.');
  const entry = JSON.parse(raw) as { h: string; a: number };
  if (!safeEqual(entry.h, codeHash(purpose, phone, code))) {
    const attempts = entry.a + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await redis.del(key);
      throw new AppError('OTP_INVALID', 'Too many wrong codes. Ask for a new one.', { attemptsLeft: 0 });
    }
    const ttl = await redis.ttl(key);
    if (ttl > 0) await redis.set(key, JSON.stringify({ h: entry.h, a: attempts }), 'EX', ttl);
    throw new AppError('OTP_INVALID', 'That code is not right', { attemptsLeft: OTP_MAX_ATTEMPTS - attempts });
  }
  // Whoever deletes it first wins: two requests with the same code can't both log in.
  if ((await redis.del(key)) === 0) throw new AppError('OTP_EXPIRED', 'This code has expired. Ask for a new one.');
}

/** Proof that this browser verified `phone`, for finishing sign-up. Single use, 15 minutes. */
export async function issueSignupTicket(phone: string): Promise<string> {
  const ticket = randomToken(24);
  await getRedis().set(keys.signup(ticket), phone, 'EX', SIGNUP_TICKET_SEC);
  return ticket;
}

export async function readSignupTicket(ticket: string): Promise<string> {
  const phone = await getRedis().get(keys.signup(ticket));
  if (!phone) throw new AppError('OTP_EXPIRED', 'Your sign-up session expired. Verify your number again.');
  return phone;
}

export async function dropSignupTicket(ticket: string): Promise<void> {
  await getRedis().del(keys.signup(ticket));
}
