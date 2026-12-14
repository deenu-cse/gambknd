import { env } from '../config/env.js';

const E164 = /^\+[1-9]\d{7,14}$/;

/**
 * Turns what a person types into E.164 (+919876543210), or null when it can't be a phone number.
 * Spaces, dashes, dots and brackets are dropped. A leading 00 is the international prefix. A bare
 * 10-digit number, or one with a single trunk 0 in front, gets the default country code.
 */
export function normalizePhone(input: string, defaultCountryCode = env.PHONE_DEFAULT_COUNTRY_CODE): string | null {
  const raw = input.trim().replace(/[\s().-]/g, '');
  if (!/^\+?\d+$/.test(raw)) return null;
  let phone: string;
  if (raw.startsWith('+')) phone = raw;
  else if (raw.startsWith('00')) phone = `+${raw.slice(2)}`;
  else if (raw.length === 10) phone = `+${defaultCountryCode}${raw}`;
  else if (raw.length === 11 && raw.startsWith('0')) phone = `+${defaultCountryCode}${raw.slice(1)}`;
  else phone = `+${raw}`;
  if (!E164.test(phone)) return null;
  // Indian mobile numbers are 10 digits starting 6-9; reject the obvious typos early.
  if (phone.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(phone)) return null;
  return phone;
}

/** "+91 98•••••210": enough to recognise your own number, not enough to read someone else's. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/^\+/, '');
  if (digits.length < 7) return '•'.repeat(digits.length);
  const cc = phone.startsWith('+91') ? '91' : digits.slice(0, digits.length - 10 > 0 ? digits.length - 10 : 1);
  const rest = digits.slice(cc.length);
  return `+${cc} ${rest.slice(0, 2)}${'•'.repeat(Math.max(0, rest.length - 5))}${rest.slice(-3)}`;
}

/** Twilio's address form for WhatsApp. */
export const whatsappAddress = (phone: string): string => `whatsapp:${phone}`;

/** "whatsapp:+919876543210" → "+919876543210"; null for anything else. */
export function fromWhatsappAddress(address: string | undefined): string | null {
  const m = /^whatsapp:(\+\d{8,15})$/.exec(address ?? '');
  return m?.[1] ?? null;
}
