import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import type { ApprovalStatus, TwilioClient } from '../../providers/whatsapp/twilio.client.js';
import type { WaKind } from './whatsappMessage.model.js';

/**
 * Every WhatsApp message Gamb sends, in two forms:
 * - a Content template (live mode, business-initiated): created in Twilio and approved by WhatsApp;
 * - free-form text: the sandbox, and live replies inside the 24-hour window.
 * Template names come from APP_NAME, so they read "gamb_login_code" and so on.
 */

export type TemplateKind = Exclude<WaKind, 'test'>;
export type TemplateCategory = 'AUTHENTICATION' | 'UTILITY' | 'MARKETING';
export type Vars = Record<string, string>;

type ContentClient = Pick<TwilioClient, 'listContent' | 'createContent' | 'approvalStatus' | 'submitApproval'>;

interface TemplateDef {
  kind: TemplateKind;
  suffix: string;
  category: TemplateCategory;
  /** Var names in placeholder order: keys[0] fills {{1}}. */
  keys: string[];
  /** Content API `types`, plus sample values WhatsApp reviews the template with. */
  types: Record<string, unknown>;
  samples: Record<string, string>;
}

const text = (body: string) => ({ 'twilio/text': { body } });

const DEFS: readonly TemplateDef[] = [
  {
    kind: 'otp',
    suffix: 'login_code',
    category: 'AUTHENTICATION',
    keys: ['code'],
    // WhatsApp writes the body itself ("<code> is your verification code."); we pick the extras.
    types: { 'whatsapp/authentication': { add_security_recommendation: true, code_expiration_minutes: 5, actions: [{ type: 'COPY_CODE', copy_code_text: 'Copy code' }] } },
    samples: {},
  },
  {
    kind: 'linked',
    suffix: 'whatsapp_linked',
    category: 'UTILITY',
    keys: ['app'],
    types: text('Your WhatsApp number is now linked to your {{1}} account. You will get login codes and the alerts you turned on here. Reply STOP to turn alerts off.'),
    samples: { 1: 'Gamb' },
  },
  {
    kind: 'security',
    suffix: 'security_alert',
    category: 'UTILITY',
    keys: ['app', 'device', 'time'],
    types: text('New sign-in to your {{1}} account from {{2}} on {{3}}. If this was not you, change your password and log out other sessions from your profile.'),
    samples: { 1: 'Gamb', 2: 'Chrome on Windows', 3: '14 Dec, 7:05 PM IST' },
  },
  {
    kind: 'match_reminder',
    suffix: 'match_reminder',
    category: 'UTILITY',
    keys: ['match', 'time', 'count'],
    types: text('Reminder: {{1}} starts at {{2}}. You have {{3}} open predictions on this match.'),
    samples: { 1: 'India vs Australia, 1st T20I', 2: '7:30 PM IST', 3: '2' },
  },
  {
    kind: 'match_results',
    suffix: 'match_results',
    category: 'UTILITY',
    keys: ['match', 'settled', 'net', 'balance'],
    types: text('Your predictions on {{1}} are settled: {{2}} in total, with a net result of {{3}} play tokens. Your balance is {{4}} play tokens.'),
    samples: { 1: 'India vs Australia, 1st T20I', 2: '3', 3: '+250', 4: '12,400' },
  },
  {
    kind: 'bonus',
    suffix: 'daily_bonus',
    category: 'MARKETING',
    keys: ['amount', 'app'],
    types: text('Your daily bonus of {{1}} play tokens is ready to claim in your {{2}} wallet.'),
    samples: { 1: '100', 2: 'Gamb' },
  },
];

export const templatePrefix = (): string => env.APP_NAME.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
const nameOf = (d: TemplateDef): string => `${templatePrefix()}_${d.suffix}`;
const defOf = (kind: TemplateKind): TemplateDef => {
  const d = DEFS.find((x) => x.kind === kind);
  if (!d) throw new Error(`no template for ${kind}`);
  return d;
};

/** ContentVariables for a template send: {"1": first var, ...}. */
export function templateVariables(kind: TemplateKind, vars: Vars): Record<string, string> {
  return Object.fromEntries(defOf(kind).keys.map((k, i) => [String(i + 1), vars[k] ?? '']));
}

/** Matches the sandbox's pre-approved "Your {{1}} code is {{2}}", the one template the sandbox can send any time. */
export const sandboxOtpText = (vars: Vars): string => `Your ${env.APP_NAME} code is ${vars.code ?? ''}`;

/** Free-form versions: the sandbox, and live replies inside the 24-hour window. Links are allowed here. */
export function freeformText(kind: WaKind, v: Vars): string {
  const app = env.APP_NAME;
  const link = v.link ? `\n${v.link}` : '';
  switch (kind) {
    case 'otp':
      return `${v.code ?? ''} is your ${app} login code. It expires in 5 minutes. Do not share it with anyone.`;
    case 'linked':
      return `✅ Your WhatsApp number is now linked to your ${app} account. You'll get login codes and the alerts you turned on here.\n\nReply STOP to turn alerts off, START to turn them back on.`;
    case 'security':
      return `🔐 New sign-in to your ${app} account from ${v.device ?? 'a new device'} on ${v.time ?? 'just now'}.\nIf this wasn't you, change your password and log out other sessions.${link}`;
    case 'match_reminder':
      return `🏏 Reminder: ${v.match ?? 'Your match'} starts at ${v.time ?? 'soon'}. You have ${v.count ?? 'some'} open prediction${v.count === '1' ? '' : 's'} on this match.${link}`;
    case 'match_results':
      return `🏁 Your predictions on ${v.match ?? 'the match'} are settled: ${v.settled ?? '0'} in total, with a net result of ${v.net ?? '0'} play tokens. Your balance is ${v.balance ?? '0'} play tokens.${link}`;
    case 'bonus':
      return `🎁 Your daily bonus of ${v.amount ?? ''} play tokens is ready to claim in your ${app} wallet.${link}`;
    case 'test':
      return `✅ Test message from ${app}: WhatsApp messages are working.`;
  }
}

export interface TemplateState {
  kind: TemplateKind;
  name: string;
  category: TemplateCategory;
  sid: string | null;
  status: ApprovalStatus | 'missing';
  rejectionReason: string | null;
}

/** Where each template stands in Twilio: missing, unsubmitted, pending, approved, rejected... */
export async function templateStates(client: ContentClient): Promise<TemplateState[]> {
  const byName = new Map((await client.listContent()).map((c) => [c.friendlyName, c]));
  const states: TemplateState[] = [];
  for (const d of DEFS) {
    const c = byName.get(nameOf(d));
    if (!c) {
      states.push({ kind: d.kind, name: nameOf(d), category: d.category, sid: null, status: 'missing', rejectionReason: null });
      continue;
    }
    const a = await client.approvalStatus(c.sid);
    states.push({ kind: d.kind, name: nameOf(d), category: d.category, sid: c.sid, status: a.status, rejectionReason: a.rejectionReason });
  }
  return states;
}

/**
 * Creates the templates Twilio doesn't have yet and, with `submit`, sends the unsubmitted ones to
 * WhatsApp for approval (needs a registered WhatsApp sender; the sandbox can't use them).
 * Safe to run again: nothing that exists is created twice or resubmitted.
 */
export async function syncTemplates(client: ContentClient, opts: { submit: boolean }): Promise<TemplateState[]> {
  const before = await templateStates(client);
  for (const s of before) {
    const d = defOf(s.kind);
    if (s.status === 'missing') {
      const variables = Object.keys(d.samples).length > 0 ? d.samples : undefined;
      const created = await client.createContent({ friendly_name: s.name, language: 'en', ...(variables ? { variables } : {}), types: d.types });
      s.sid = created.sid;
      s.status = 'unsubmitted';
      logger.info({ template: s.name, sid: created.sid }, 'whatsapp template created');
    }
    if (opts.submit && s.sid && s.status === 'unsubmitted') {
      const a = await client.submitApproval(s.sid, s.name, d.category);
      s.status = a.status;
      logger.info({ template: s.name, status: a.status }, 'whatsapp template submitted for approval');
    }
  }
  invalidateTemplateCache();
  return before;
}

const CACHE_MS = 10 * 60_000;
let cache: { at: number; sids: Map<TemplateKind, string> } | undefined;

export function invalidateTemplateCache(): void {
  cache = undefined;
}

/** SID of the approved template for a kind, or null. Approval states are cached for ten minutes. */
export async function approvedTemplateSid(client: ContentClient, kind: TemplateKind): Promise<string | null> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    try {
      const states = await templateStates(client);
      cache = { at: Date.now(), sids: new Map(states.filter((s) => s.status === 'approved' && s.sid).map((s) => [s.kind, s.sid as string])) };
    } catch (err) {
      logger.warn({ err }, 'could not read WhatsApp template approvals');
      cache = { at: Date.now() - CACHE_MS + 60_000, sids: cache?.sids ?? new Map<TemplateKind, string>() }; // retry in a minute
    }
  }
  return cache.sids.get(kind) ?? null;
}
