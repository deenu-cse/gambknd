import { env, isTest } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { TwilioClient, TwilioError, type MessageState, type SendMessageInput } from '../../providers/whatsapp/twilio.client.js';
import { whatsappAddress } from '../../utils/phone.js';
import type { WhatsappSettings } from '../settings/settings.model.js';
import { getSettings, type PlatformSettings } from '../settings/settings.service.js';
import { User, type WhatsappPrefs } from '../users/user.model.js';
import { approvedTemplateSid, freeformText, sandboxOtpText, templateVariables, type Vars } from './templates.js';
import { WA_STATUS_RANK, WhatsAppMessage, type WaKind, type WaStatus } from './whatsappMessage.model.js';

export type WhatsAppMode = 'off' | 'sandbox' | 'live';
export type TwilioLike = Pick<TwilioClient, 'sendMessage' | 'fetchMessage' | 'listContent' | 'createContent' | 'approvalStatus' | 'submitApproval'>;

let clientOverride: TwilioLike | null | undefined;
let modeOverride: WhatsAppMode | undefined;
let realClient: TwilioClient | undefined;

/** Tests swap in a fake Twilio and a mode. `null` puts both back. */
export function setWhatsAppForTests(opts: { client: TwilioLike | null; mode: WhatsAppMode } | null): void {
  clientOverride = opts ? opts.client : undefined;
  modeOverride = opts ? opts.mode : undefined;
}

export function whatsappMode(): WhatsAppMode {
  return modeOverride ?? env.WHATSAPP_MODE;
}

/** null when Twilio credentials are missing. Tests never get the real client. */
export function twilioClient(): TwilioLike | null {
  if (clientOverride !== undefined) return clientOverride;
  if (isTest || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return null;
  realClient ??= new TwilioClient({
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    ...(env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET ? { apiKeySid: env.TWILIO_API_KEY_SID, apiKeySecret: env.TWILIO_API_KEY_SECRET } : {}),
    timeoutMs: env.TWILIO_TIMEOUT_MS,
  });
  return realClient;
}

/** The server can send: a mode is set and Twilio credentials are present. */
export function whatsappConfigured(): boolean {
  return whatsappMode() !== 'off' && twilioClient() !== null;
}

/** ...and the admin's master switch is on. */
export function whatsappActive(s: PlatformSettings): boolean {
  return whatsappConfigured() && s.whatsapp.enabled;
}

export interface WhatsAppPublicStatus {
  enabled: boolean;
  loginEnabled: boolean;
  mode: 'sandbox' | 'live' | null;
  /** Number players can message, E.164. */
  number: string | null;
  /** Sandbox only: what a player sends first, e.g. "join silver-tiger". */
  sandboxJoinCode: string | null;
}

export function whatsappPublicStatus(s: PlatformSettings): WhatsAppPublicStatus {
  const enabled = whatsappActive(s);
  const mode = enabled ? (whatsappMode() as 'sandbox' | 'live') : null;
  return {
    enabled,
    loginEnabled: enabled && s.whatsapp.loginOtp,
    mode,
    number: enabled ? env.TWILIO_WHATSAPP_FROM : null,
    sandboxJoinCode: mode === 'sandbox' ? (env.TWILIO_SANDBOX_JOIN_CODE ?? null) : null,
  };
}

export const webhookUrls = (): { inbound: string; status: string } | null => {
  const base = env.PUBLIC_API_URL?.replace(/\/$/, '');
  return base ? { inbound: `${base}/api/webhooks/twilio/whatsapp/inbound`, status: `${base}/api/webhooks/twilio/whatsapp/status` } : null;
};

function senderParams(): Pick<SendMessageInput, 'from' | 'messagingServiceSid' | 'statusCallback'> {
  const hooks = webhookUrls();
  return {
    from: whatsappAddress(env.TWILIO_WHATSAPP_FROM),
    ...(whatsappMode() === 'live' && env.TWILIO_MESSAGING_SERVICE_SID ? { messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID } : {}),
    ...(hooks ? { statusCallback: hooks.status } : {}),
  };
}

/** Twilio's many in-flight states collapse to ours. */
export function toWaStatus(twilioStatus: string): WaStatus {
  switch (twilioStatus) {
    case 'sent':
    case 'delivered':
    case 'read':
    case 'failed':
    case 'undelivered':
      return twilioStatus;
    case 'canceled':
      return 'failed';
    default:
      return 'queued'; // queued, accepted, scheduled, sending
  }
}

export interface WaJob {
  kind: WaKind;
  /** E.164 */
  to: string;
  userId?: string | null;
  vars: Vars;
  /** One message per event. */
  dedupeKey?: string;
}

export interface WaResult {
  status: WaStatus;
  sid: string | null;
  error: TwilioError | null;
  skipped: string | null;
}

const skippedResult = (reason: string): WaResult => ({ status: 'skipped', sid: null, error: null, skipped: reason });

const WINDOW_MS = 24 * 3600 * 1000;

/** null: we don't know (no message from them on record), so a free-form attempt is still worth making. */
const windowState = (lastInboundAt: Date | null | undefined, now = Date.now()): boolean | null =>
  lastInboundAt ? now - new Date(lastInboundAt).getTime() < WINDOW_MS : null;

type Composed = { input: Pick<SendMessageInput, 'body' | 'contentSid' | 'contentVariables'>; via: 'template' | 'freeform' | 'sandbox_template' } | { skip: string };

async function compose(client: TwilioLike, kind: WaKind, vars: Vars, windowOpen: boolean | null): Promise<Composed> {
  if (whatsappMode() === 'sandbox') {
    // The sandbox only sends its own pre-approved templates outside the window; this one fits a login code.
    if (kind === 'otp') return { input: { body: sandboxOtpText(vars) }, via: 'sandbox_template' };
    if (windowOpen === false) return { skip: 'outside the 24-hour window' };
    return { input: { body: freeformText(kind, vars) }, via: 'freeform' };
  }
  const sid = kind === 'test' ? null : await approvedTemplateSid(client, kind);
  if (sid) return { input: { contentSid: sid, contentVariables: templateVariables(kind as Exclude<WaKind, 'test'>, vars) }, via: 'template' };
  if (windowOpen === false) return { skip: 'no approved template and outside the 24-hour window' };
  return { input: { body: freeformText(kind, vars) }, via: 'freeform' };
}

const FINAL_OK = new Set(['sent', 'delivered', 'read']);
const FINAL_BAD = new Set(['failed', 'undelivered', 'canceled']);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Many WhatsApp failures (not joined, not on WhatsApp) only show a moment after Twilio accepts
 * the message. Polls briefly so a login screen can say what went wrong.
 */
async function settle(client: TwilioLike, state: MessageState, waitMs: number): Promise<MessageState> {
  let current = state;
  const until = Date.now() + waitMs;
  while (!FINAL_OK.has(current.status) && !FINAL_BAD.has(current.status) && Date.now() < until) {
    await pause(Math.min(1000, Math.max(0, until - Date.now())));
    try {
      current = await client.fetchMessage(state.sid);
    } catch {
      break;
    }
  }
  return current;
}

async function updateLog(id: unknown, set: Record<string, unknown>): Promise<void> {
  await WhatsAppMessage.updateOne({ _id: id }, { $set: set }).catch((err: unknown) => logger.warn({ err }, 'whatsapp log update failed'));
}

/**
 * Sends one message now and records it. Never throws for recipient problems (the result says so);
 * throws TwilioError only for transient failures, so a queue can retry.
 */
export async function sendWhatsApp(job: WaJob, opts: { lastInboundAt?: Date | null; waitForFailureMs?: number } = {}): Promise<WaResult> {
  const client = twilioClient();
  if (!client || whatsappMode() === 'off') return skippedResult('WhatsApp is not configured');

  // The log row doubles as the claim: a second send for the same dedupeKey hits the unique index.
  let logId: unknown;
  try {
    logId = (await WhatsAppMessage.create({ userId: job.userId ?? null, to: job.to, kind: job.kind, dedupeKey: job.dedupeKey ?? null, status: 'sending' }))._id;
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    const prior = await WhatsAppMessage.findOne({ dedupeKey: job.dedupeKey }).select('status providerSid').lean();
    return { status: prior?.status ?? 'skipped', sid: prior?.providerSid ?? null, error: null, skipped: 'already sent' };
  }

  const composed = await compose(client, job.kind, job.vars, windowState(opts.lastInboundAt));
  if ('skip' in composed) {
    await updateLog(logId, { status: 'skipped', error: composed.skip });
    return skippedResult(composed.skip);
  }

  let state: MessageState;
  try {
    state = await client.sendMessage({ to: whatsappAddress(job.to), ...senderParams(), ...composed.input });
  } catch (err) {
    const e = err instanceof TwilioError ? err : new TwilioError('WhatsApp send failed', 'other', null, null);
    if (e.permanent) {
      await updateLog(logId, { status: 'failed', via: composed.via, errorCode: e.code, error: e.message.slice(0, 300) });
      return { status: 'failed', sid: null, error: e, skipped: null };
    }
    // Transient: free the claim so a retry can send it.
    if (job.dedupeKey) await WhatsAppMessage.deleteOne({ _id: logId }).catch(() => undefined);
    else await updateLog(logId, { status: 'failed', via: composed.via, errorCode: e.code, error: e.message.slice(0, 300) });
    throw e;
  }

  if (opts.waitForFailureMs) state = await settle(client, state, opts.waitForFailureMs);
  const status = toWaStatus(state.status);
  const failed = status === 'failed' || status === 'undelivered';
  await updateLog(logId, {
    status,
    via: composed.via,
    providerSid: state.sid,
    errorCode: state.errorCode,
    error: state.errorMessage?.slice(0, 300) ?? null,
  });
  return {
    status,
    sid: state.sid,
    error: failed ? TwilioError.fromCode(state.errorCode, state.errorMessage ?? 'WhatsApp could not deliver the message') : null,
    skipped: null,
  };
}

/** Which player switch and which admin switch each optional message obeys. */
const PREF_OF: Partial<Record<WaKind, keyof WhatsappPrefs>> = {
  security: 'securityAlerts',
  match_reminder: 'matchReminders',
  match_results: 'matchResults',
  bonus: 'bonusReminders',
};
const SWITCH_OF: Partial<Record<WaKind, keyof WhatsappSettings>> = {
  security: 'securityAlerts',
  match_reminder: 'matchReminders',
  match_results: 'matchResults',
  bonus: 'bonusReminders',
};

/** Whether this kind of alert is switched on, by the admin and (for a player) by the player. */
export function alertAllowed(kind: WaKind, s: PlatformSettings, user?: { whatsapp?: { optIn?: boolean; optedOutAt?: Date | null; prefs?: Partial<WhatsappPrefs> } | null } | null): boolean {
  const sw = SWITCH_OF[kind];
  if (sw && !s.whatsapp[sw]) return false;
  if (!user) return true;
  const pref = PREF_OF[kind];
  if (!pref) return true;
  return Boolean(user.whatsapp?.optIn) && !user.whatsapp?.optedOutAt && user.whatsapp?.prefs?.[pref] !== false;
}

/**
 * Delivers a queued player message, re-checking at send time: the number must still be theirs and
 * the alert still wanted (they may have changed it since it was queued).
 */
export async function deliverQueued(job: WaJob): Promise<WaResult> {
  const s = await getSettings();
  if (!whatsappActive(s)) return skippedResult('WhatsApp is switched off');
  let lastInboundAt: Date | null = null;
  if (job.userId) {
    const u = await User.findById(job.userId).select('phone whatsapp').lean();
    if (!u || u.phone !== job.to) return skippedResult('number no longer linked');
    if (!alertAllowed(job.kind, s, u)) return skippedResult('alert turned off');
    lastInboundAt = u.whatsapp?.lastInboundAt ?? null;
  }
  return sendWhatsApp(job, { lastInboundAt });
}

type Enqueuer = (job: WaJob) => Promise<void>;

/** Default (tests, scripts): deliver in-process. The API and worker processes switch to the BullMQ queue. */
let enqueuer: Enqueuer = async (job) => {
  await deliverQueued(job);
};

export function setWhatsAppEnqueuer(fn: Enqueuer): void {
  enqueuer = fn;
}

/** Fire-and-forget for alerts: a WhatsApp problem never fails the action that caused it. */
export async function queueWhatsApp(job: WaJob): Promise<void> {
  if (!whatsappConfigured()) return;
  try {
    await enqueuer(job);
  } catch (err) {
    logger.warn({ err, kind: job.kind }, 'whatsapp message not queued');
  }
}

/** Applies a Twilio status callback, never moving a message backwards. */
export async function applyStatusCallback(sid: string, twilioStatus: string, errorCode: number | null): Promise<void> {
  const doc = await WhatsAppMessage.findOne({ providerSid: sid }).select('status').lean();
  if (!doc) return;
  const next = toWaStatus(twilioStatus);
  if (WA_STATUS_RANK[next] <= WA_STATUS_RANK[doc.status]) return;
  await WhatsAppMessage.updateOne({ _id: doc._id }, { $set: { status: next, ...(errorCode ? { errorCode } : {}) } });
}
