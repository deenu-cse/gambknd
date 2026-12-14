import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { env, isTest } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { isValidTwilioSignature } from '../../providers/whatsapp/twilio.client.js';
import { fromWhatsappAddress } from '../../utils/phone.js';
import { User } from '../users/user.model.js';
import { applyStatusCallback } from './whatsapp.service.js';

/** Webhook signatures are checked with the auth token; tests set their own. */
let tokenOverride: string | undefined;
export function setWebhookTokenForTests(token: string | undefined): void {
  tokenOverride = token;
}
const authToken = (): string | undefined => tokenOverride ?? (isTest ? undefined : env.TWILIO_AUTH_TOKEN);

/** The URL Twilio called, as Twilio saw it: PUBLIC_API_URL when set, else this request's own host. */
function calledUrl(req: Request): string {
  const base = env.PUBLIC_API_URL?.replace(/\/$/, '') ?? `${req.protocol}://${req.get('host') ?? 'localhost'}`;
  return `${base}${req.originalUrl}`;
}

const verifySignature: RequestHandler = (req, res, next) => {
  const token = authToken();
  if (!token) {
    res.status(503).type('text/plain').send('WhatsApp webhooks are not configured');
    return;
  }
  if (!isValidTwilioSignature(token, calledUrl(req), (req.body ?? {}) as Record<string, unknown>, req.get('x-twilio-signature'))) {
    logger.warn({ url: req.originalUrl }, 'twilio webhook with a bad signature');
    res.status(403).type('text/plain').send('Bad signature');
    return;
  }
  next();
};

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A TwiML reply goes back inside the window the player's own message just opened: no template needed. */
function twiml(res: Response, reply?: string): void {
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response>${reply ? `<Message>${xml(reply)}</Message>` : ''}</Response>`);
}

const STOP = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'BAND', 'BAND KARO']);
const START = new Set(['START', 'UNSTOP', 'SUBSCRIBE', 'YES', 'CHALU', 'SHURU']);
const HELP = new Set(['HELP', 'INFO', 'MADAD']);

/** STOP / START / HELP keywords, and the 24-hour window every message from a player opens. */
async function inbound(req: Request, res: Response): Promise<void> {
  const body = req.body as Record<string, string | undefined>;
  const phone = fromWhatsappAddress(body.From);
  if (!phone) return twiml(res);
  const word = (body.Body ?? '').trim().toUpperCase().replace(/[.!]+$/, '');
  const app = env.APP_NAME;
  const site = env.USER_APP_URL.replace(/\/$/, '');
  const user = await User.findOne({ phone }).select('phone whatsapp');
  if (user) user.whatsapp.lastInboundAt = new Date();

  let reply: string | undefined;
  if (STOP.has(word)) {
    if (user) {
      user.whatsapp.optIn = false;
      user.whatsapp.optedOutAt = new Date();
    }
    reply = `You won't get ${app} alerts on WhatsApp any more. Login codes still come when you ask for one. Reply START to turn alerts back on.`;
  } else if (START.has(word)) {
    if (user) {
      user.whatsapp.optIn = true;
      user.whatsapp.optedOutAt = null;
      reply = `${app} alerts are back on. Choose which ones you get in your profile: ${site}/profile`;
    } else {
      reply = `This number isn't linked to a ${app} account yet. Link it in your profile: ${site}/profile`;
    }
  } else if (HELP.has(word)) {
    reply = `${app} sends login codes and the match alerts you turn on. Reply STOP to turn alerts off, START to turn them on. Manage them at ${site}/profile`;
  } else if (!user) {
    reply = `Hi! This is ${app}. This number isn't linked to an account yet. Log in with WhatsApp or link it in your profile: ${site}/profile`;
  }
  if (user) await user.save();
  twiml(res, reply);
}

async function status(req: Request, res: Response): Promise<void> {
  const body = req.body as Record<string, string | undefined>;
  const sid = body.MessageSid ?? body.SmsSid;
  const state = body.MessageStatus ?? body.SmsStatus;
  if (sid && state) {
    const code = body.ErrorCode ? Number(body.ErrorCode) : null;
    await applyStatusCallback(sid, state, Number.isFinite(code) ? code : null);
  }
  res.status(204).end();
}

/** Mounted at /api/webhooks/twilio, outside /api's JSON-only CSRF rule: Twilio posts form data. */
export function createTwilioWebhookRouter(): Router {
  const r = Router();
  r.use(express.urlencoded({ extended: false, limit: '64kb' }));
  r.use(verifySignature);
  r.post('/whatsapp/inbound', inbound);
  r.post('/whatsapp/status', status);
  return r;
}
