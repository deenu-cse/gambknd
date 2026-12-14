import type { Request, Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { authOf } from '../../middleware/auth.js';
import { AppError } from '../../utils/errors.js';
import { sendOk } from '../../utils/http.js';
import { maskPhone } from '../../utils/phone.js';
import { recordAudit } from '../audit/audit.service.js';
import { phoneInputSchema } from '../auth/auth.schema.js';
import { getSettings } from '../settings/settings.service.js';
import { User } from '../users/user.model.js';
import { requirePhone } from './otp.service.js';
import { syncTemplates, templateStates, type TemplateState } from './templates.js';
import { sendWhatsApp, twilioClient, webhookUrls, whatsappActive, whatsappConfigured, whatsappMode } from './whatsapp.service.js';
import { WA_STATUSES, WhatsAppMessage, type WaStatus } from './whatsappMessage.model.js';

const reason = z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500);
export const whatsappTestSchema = z.object({ phone: phoneInputSchema, reason }).strict();
export const whatsappTemplatesSchema = z.object({ submit: z.boolean(), reason }).strict();

const actor = (req: Request) => {
  const a = authOf(req);
  return { id: a.userId, role: a.role, ip: req.ip ?? null };
};

const maskSid = (sid: string | undefined): string | null => (sid ? `${sid.slice(0, 4)}…${sid.slice(-4)}` : null);

/** Reading template states costs one Twilio call per template: the panel reuses them for a minute. */
let templateCache: { client: object; at: number; states: TemplateState[] | null; error: string | null } | undefined;

async function cachedTemplates(force = false): Promise<{ states: TemplateState[] | null; error: string | null }> {
  const client = twilioClient();
  if (!client) return { states: null, error: null };
  if (!force && templateCache?.client === client && Date.now() - templateCache.at < 60_000) return templateCache;
  try {
    templateCache = { client, at: Date.now(), states: await templateStates(client), error: null };
  } catch (err) {
    templateCache = { client, at: Date.now(), states: null, error: err instanceof Error ? err.message : 'Could not read templates' };
  }
  return templateCache;
}

/** Everything the admin's WhatsApp panel shows: setup, templates, last-24h delivery and recent messages. */
export async function adminWhatsAppStatus(_req: Request, res: Response): Promise<void> {
  const s = await getSettings();
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const [linked, optedIn, byStatus, recent, templates] = await Promise.all([
    User.countDocuments({ phone: { $type: 'string' } }),
    User.countDocuments({ phone: { $type: 'string' }, 'whatsapp.optIn': true }),
    WhatsAppMessage.aggregate<{ _id: WaStatus; n: number }>([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    WhatsAppMessage.find().sort({ createdAt: -1 }).limit(25).lean(),
    cachedTemplates(),
  ]);
  const last24h = Object.fromEntries(WA_STATUSES.map((st) => [st, byStatus.find((b) => b._id === st)?.n ?? 0]));
  sendOk(res, {
    mode: whatsappMode(),
    configured: whatsappConfigured(),
    active: whatsappActive(s),
    settings: s.whatsapp,
    setup: {
      accountSid: maskSid(env.TWILIO_ACCOUNT_SID),
      authToken: Boolean(env.TWILIO_AUTH_TOKEN),
      apiKey: Boolean(env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET),
      from: env.TWILIO_WHATSAPP_FROM,
      messagingService: Boolean(env.TWILIO_MESSAGING_SERVICE_SID),
      sandboxJoinCode: env.TWILIO_SANDBOX_JOIN_CODE ?? null,
      webhooks: webhookUrls(),
    },
    players: { linked, optedIn },
    last24h,
    templates: templates.states,
    templatesError: templates.error,
    recent: recent.map((m) => ({
      id: m._id.toString(),
      kind: m.kind,
      to: maskPhone(m.to),
      status: m.status,
      via: m.via,
      errorCode: m.errorCode,
      error: m.error,
      createdAt: m.createdAt,
    })),
  });
}

/** Sends a free-form test message. In the sandbox the number must have joined; live, it must have messaged us in the last 24h. */
export async function adminWhatsAppTest(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof whatsappTestSchema>;
  if (!whatsappConfigured()) throw new AppError('WHATSAPP_UNAVAILABLE', 'WhatsApp is not configured on the server (WHATSAPP_MODE and Twilio credentials)');
  const phone = requirePhone(body.phone);
  const result = await sendWhatsApp({ kind: 'test', to: phone, userId: null, vars: {} }, { waitForFailureMs: 5_000 }).catch((err: unknown) => {
    throw new AppError('WHATSAPP_UNAVAILABLE', err instanceof Error ? err.message : 'Twilio did not accept the message');
  });
  await recordAudit(actor(req), { action: 'whatsapp.test', targetType: 'whatsapp', targetId: maskPhone(phone), reason: body.reason, after: { status: result.status } });
  sendOk(res, { to: maskPhone(phone), status: result.status, errorCode: result.error?.code ?? null, error: result.error?.message ?? result.skipped });
}

/** Creates any missing templates in Twilio; with `submit`, sends them to WhatsApp for approval. */
export async function adminWhatsAppTemplates(req: Request, res: Response): Promise<void> {
  const body = req.body as z.infer<typeof whatsappTemplatesSchema>;
  const client = twilioClient();
  if (!client) throw new AppError('WHATSAPP_UNAVAILABLE', 'Add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN on the server first');
  if (body.submit && whatsappMode() !== 'live') {
    throw new AppError('INVALID_STATE', 'Templates can only be submitted for approval with your own WhatsApp sender (WHATSAPP_MODE=live). The sandbox cannot use them.');
  }
  let states: TemplateState[];
  try {
    states = await syncTemplates(client, { submit: body.submit });
  } catch (err) {
    throw new AppError('WHATSAPP_UNAVAILABLE', err instanceof Error ? `Twilio: ${err.message}` : 'Twilio did not accept the templates');
  }
  templateCache = undefined;
  await recordAudit(actor(req), { action: body.submit ? 'whatsapp.templates.submit' : 'whatsapp.templates.create', targetType: 'whatsapp', targetId: 'templates', reason: body.reason, after: states.map((t) => ({ name: t.name, status: t.status })) });
  sendOk(res, { templates: (await cachedTemplates(true)).states ?? states });
}
