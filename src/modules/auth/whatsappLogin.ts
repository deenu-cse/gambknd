import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/errors.js';
import { User } from '../users/user.model.js';
import { checkOtp, dropSignupTicket, issueSignupTicket, readSignupTicket, requirePhone, sendOtp, type OtpSent } from '../whatsapp/otp.service.js';
import { queueWhatsApp } from '../whatsapp/whatsapp.service.js';
import { assertCanLogin, completeLogin, type AuthResult } from './auth.service.js';
import type { WhatsappSignupInput } from './auth.schema.js';
import { provisionNewUser } from './provisioning.js';
import type { ClientInfo } from './session.service.js';
import { sendVerificationEmail } from './userToken.service.js';

/**
 * "Continue with WhatsApp": a code on WhatsApp logs in the account linked to that number. A number
 * with no account gets a short-lived ticket to finish signing up (name, email, terms).
 * The same answer goes out whether or not the number has an account, until the code is checked.
 */
export async function startWhatsAppLogin(phoneInput: string): Promise<OtpSent> {
  return sendOtp('login', requirePhone(phoneInput));
}

export type WhatsAppVerifyResult = { kind: 'login'; result: AuthResult } | { kind: 'signup'; signupToken: string; phone: string };

export async function verifyWhatsAppLogin(phoneInput: string, code: string, client: ClientInfo): Promise<WhatsAppVerifyResult> {
  const phone = requirePhone(phoneInput);
  await checkOtp('login', phone, code);
  const user = await User.findOne({ phone }).select('+passwordHash');
  if (!user) return { kind: 'signup', signupToken: await issueSignupTicket(phone), phone };
  assertCanLogin(user);
  return { kind: 'login', result: await completeLogin(user, 'user', client) };
}

export async function completeWhatsAppSignup(input: WhatsappSignupInput, client: ClientInfo): Promise<AuthResult> {
  const phone = await readSignupTicket(input.signupToken);
  if (await User.exists({ phone })) throw new AppError('PHONE_TAKEN', 'This WhatsApp number already has an account. Log in with it instead.');
  if (await User.exists({ email: input.email })) {
    throw new AppError('EMAIL_TAKEN', 'An account with this email already exists. Log in with your email, then link WhatsApp from your profile.');
  }
  const user = await provisionNewUser({ name: input.name, email: input.email, passwordHash: null, emailVerified: false, phone });
  await dropSignupTicket(input.signupToken);
  sendVerificationEmail(user).catch((err: unknown) => logger.error({ err }, 'verification email failed'));
  await queueWhatsApp({ kind: 'linked', to: phone, userId: user._id.toString(), vars: { app: env.APP_NAME } });
  return completeLogin(user, 'user', client);
}
