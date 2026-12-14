import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalState, ContentItem, MessageState, SendMessageInput } from '../../providers/whatsapp/twilio.client.js';
import { twilioSignature } from '../../providers/whatsapp/twilio.client.js';
import { cookieNames, createStaff, registerAgent, STRONG_PASSWORD, uniqueEmail, useTestApp } from '../../tests/helpers.js';
import { testOutbox } from '../../utils/mailer.js';
import { AuditLog } from '../audit/audit.model.js';
import { Bet } from '../bets/bet.model.js';
import { Match } from '../matches/match.model.js';
import type { MatchChange } from '../matches/matchEvents.js';
import { User, type WhatsappPrefs } from '../users/user.model.js';
import { invalidateTemplateCache } from './templates.js';
import { alertBonusReady, onMatchChangeWhatsApp, sendMatchReminders, sendMatchResults, setResultsScheduler } from './whatsapp.alerts.js';
import { setWhatsAppForTests, type TwilioLike } from './whatsapp.service.js';
import { setWebhookTokenForTests } from './whatsapp.webhooks.js';
import { WhatsAppMessage } from './whatsappMessage.model.js';

const { app } = useTestApp();

type Outcome = { status: string; errorCode?: number };

/** Stands in for Twilio: records every message and answers the way it's told to. */
class FakeTwilio implements TwilioLike {
  readonly sent: SendMessageInput[] = [];
  /** Twilio's answer when a message is created, and when it is looked up a moment later. */
  onSend: Outcome = { status: 'sent' };
  onFetch: Outcome = { status: 'delivered' };
  readonly contents: ContentItem[] = [];
  readonly approvals = new Map<string, ApprovalState>();
  private seq = 0;

  private nextSid(prefix: string): string {
    this.seq += 1;
    return `${prefix}${this.seq.toString(16).padStart(32, '0')}`;
  }

  sendMessage(input: SendMessageInput): Promise<MessageState> {
    this.sent.push(input);
    return Promise.resolve({ sid: this.nextSid('SM'), status: this.onSend.status, errorCode: this.onSend.errorCode ?? null, errorMessage: null });
  }

  fetchMessage(sid: string): Promise<MessageState> {
    const o = this.onFetch;
    return Promise.resolve({ sid, status: o.status, errorCode: o.errorCode ?? null, errorMessage: o.errorCode ? `Twilio error ${o.errorCode}` : null });
  }

  listContent(): Promise<ContentItem[]> {
    return Promise.resolve([...this.contents]);
  }

  createContent(body: { friendly_name: string; language: string; variables?: Record<string, string>; types: Record<string, unknown> }): Promise<{ sid: string }> {
    const sid = this.nextSid('HX');
    this.contents.push({ sid, friendlyName: body.friendly_name, language: body.language, types: body.types });
    this.approvals.set(sid, { status: 'unsubmitted', category: null, rejectionReason: null });
    return Promise.resolve({ sid });
  }

  approvalStatus(sid: string): Promise<ApprovalState> {
    return Promise.resolve(this.approvals.get(sid) ?? { status: 'unsubmitted', category: null, rejectionReason: null });
  }

  submitApproval(sid: string, _name: string, category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION'): Promise<ApprovalState> {
    const a: ApprovalState = { status: 'received', category, rejectionReason: null };
    this.approvals.set(sid, a);
    return Promise.resolve(a);
  }

  approveAll(): void {
    for (const [sid, a] of this.approvals) this.approvals.set(sid, { ...a, status: 'approved' });
  }

  to(phone: string): SendMessageInput[] {
    return this.sent.filter((m) => m.to === `whatsapp:${phone}`);
  }

  /** The 6-digit code in the latest message to `phone`, from the text or the template variables. */
  lastCode(phone: string): string {
    const m = this.to(phone).at(-1);
    const code = m?.contentVariables?.['1'] ?? /\b(\d{6})\b/.exec(m?.body ?? '')?.[1];
    if (!code) throw new Error(`no code sent to ${phone}`);
    return code;
  }
}

const PHONE = '+919876543210';
const TYPED = '98765 43210';
const SANDBOX = '+14155238886';
const HOOK_TOKEN = 'webhook-test-token-0123456789';

let fake: FakeTwilio;

beforeEach(() => {
  fake = new FakeTwilio();
  setWhatsAppForTests({ client: fake, mode: 'sandbox' });
});

afterEach(() => {
  setWhatsAppForTests(null);
  setWebhookTokenForTests(undefined);
  invalidateTemplateCache();
  setResultsScheduler(async (matchId, _delayMs, attempt) => {
    await sendMatchResults(matchId, attempt);
  });
});

async function adminAgent() {
  const staff = await createStaff('admin');
  const agent = request.agent(app());
  await agent.post('/api/admin/auth/login').send({ email: staff.email, password: STRONG_PASSWORD }).expect(200);
  return agent;
}

let phoneSeq = 0;
/** A registered player with WhatsApp linked (and these alert switches). */
async function linkedPlayer(prefs: Partial<WhatsappPrefs> = {}) {
  const { agent, email, userId } = await registerAgent(app());
  phoneSeq += 1;
  const phone = `+9198765${String(10_000 + phoneSeq).slice(-5)}`;
  const set: Record<string, unknown> = { phone, 'whatsapp.optIn': true, 'whatsapp.linkedAt': new Date() };
  for (const [k, v] of Object.entries(prefs)) set[`whatsapp.prefs.${k}`] = v;
  await User.updateOne({ _id: userId }, { $set: set });
  return { agent, email, userId, phone };
}

function twilioPost(path: string, params: Record<string, string>, token = HOOK_TOKEN) {
  const signature = twilioSignature(token, `https://api.example.test${path}`, params);
  return request(app()).post(path).type('form').set('X-Twilio-Signature', signature).send(params);
}

const startLogin = (phone: string) => request(app()).post('/api/auth/whatsapp/start').send({ phone });

describe('WhatsApp status for the apps', () => {
  it('says whether WhatsApp login is on, and how to join the sandbox', async () => {
    const on = await request(app()).get('/api/status').expect(200);
    expect(on.body.data.whatsapp).toEqual({ enabled: true, loginEnabled: true, mode: 'sandbox', number: SANDBOX, sandboxJoinCode: 'join silver-tiger' });

    setWhatsAppForTests({ client: fake, mode: 'off' });
    const off = await request(app()).get('/api/status').expect(200);
    expect(off.body.data.whatsapp).toEqual({ enabled: false, loginEnabled: false, mode: null, number: null, sandboxJoinCode: null });
  });
});

describe('login with WhatsApp', () => {
  it('signs up a new number: code on WhatsApp, then name and email', async () => {
    const agent = request.agent(app());
    const start = await agent.post('/api/auth/whatsapp/start').send({ phone: TYPED }).expect(200);
    expect(start.body.data).toEqual({ to: '+91 98•••••210', expiresInSec: 300, resendInSec: 30 });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({
      to: `whatsapp:${PHONE}`,
      from: `whatsapp:${SANDBOX}`,
      statusCallback: 'https://api.example.test/api/webhooks/twilio/whatsapp/status',
    });
    // The sandbox's own pre-approved "Your {{1}} code is {{2}}" template.
    expect(fake.sent[0]?.body).toMatch(/^Your Gamb code is \d{6}$/);
    const log = await WhatsAppMessage.findOne({ to: PHONE }).lean();
    expect(log).toMatchObject({ kind: 'otp', status: 'sent', via: 'sandbox_template' });
    expect(JSON.stringify(log)).not.toContain(fake.lastCode(PHONE));

    const verify = await agent.post('/api/auth/whatsapp/verify').send({ phone: TYPED, code: fake.lastCode(PHONE) }).expect(200);
    expect(verify.body.data).toMatchObject({ needsSignup: true, phone: PHONE });
    expect(cookieNames(verify)).toEqual([]);

    const email = uniqueEmail('wa');
    const signupToken = verify.body.data.signupToken as string;
    const signup = await agent.post('/api/auth/whatsapp/signup').send({ signupToken, name: 'WhatsApp Person', email, acceptTerms: true }).expect(201);
    expect(signup.body.data.user).toMatchObject({ email, whatsapp: { phone: PHONE, optIn: true, optedOut: false } });
    expect((await agent.get('/api/users/me').expect(200)).body.data.email).toBe(email);
    expect(testOutbox.some((m) => m.to === email)).toBe(true);
    expect(fake.to(PHONE).at(-1)?.body).toContain('now linked to your Gamb account');

    // The ticket is single use.
    const again = await request(app()).post('/api/auth/whatsapp/signup').send({ signupToken, name: 'Second Try', email: uniqueEmail('wa'), acceptTerms: true });
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('OTP_EXPIRED');
  });

  it('logs in the account linked to the number', async () => {
    const { userId, phone } = await linkedPlayer();
    const agent = request.agent(app());
    await agent.post('/api/auth/whatsapp/start').send({ phone }).expect(200);
    const res = await agent.post('/api/auth/whatsapp/verify').send({ phone, code: fake.lastCode(phone) }).expect(200);
    expect(res.body.data.needsSignup).toBe(false);
    expect(res.body.data.user.id).toBe(userId);
    expect(cookieNames(res).length).toBeGreaterThan(0);
    await agent.get('/api/users/me').expect(200);
  });

  it('takes a code once, and five wrong tries burn it', async () => {
    await startLogin(PHONE).expect(200);
    const code = fake.lastCode(PHONE);
    const wrong = code === '000000' ? '111111' : '000000';
    const verify = (c: string) => request(app()).post('/api/auth/whatsapp/verify').send({ phone: PHONE, code: c });

    const first = await verify(wrong);
    expect(first.status).toBe(401);
    expect(first.body.error).toMatchObject({ code: 'OTP_INVALID', details: { attemptsLeft: 4 } });
    for (let i = 0; i < 3; i += 1) await verify(wrong).expect(401);
    const last = await verify(wrong);
    expect(last.body.error.details).toEqual({ attemptsLeft: 0 });
    const late = await verify(code);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('OTP_EXPIRED');
  });

  it('a right code cannot be used twice', async () => {
    await startLogin(PHONE).expect(200);
    const code = fake.lastCode(PHONE);
    await request(app()).post('/api/auth/whatsapp/verify').send({ phone: PHONE, code }).expect(200);
    const twice = await request(app()).post('/api/auth/whatsapp/verify').send({ phone: PHONE, code });
    expect(twice.body.error.code).toBe('OTP_EXPIRED');
  });

  it('sends one code per number every 30 seconds', async () => {
    await startLogin(PHONE).expect(200);
    const again = await startLogin(TYPED).expect(429);
    expect(again.body.error.details.retryAfterSec).toBeGreaterThan(0);
    expect(fake.sent).toHaveLength(1);
  });

  it('explains a sandbox number that has not joined, and lets it retry at once', async () => {
    fake.onSend = { status: 'queued' };
    fake.onFetch = { status: 'failed', errorCode: 63015 };
    const res = await startLogin(PHONE).expect(422);
    expect(res.body.error).toMatchObject({ code: 'WHATSAPP_NOT_REACHABLE', details: { reason: 'not_joined', joinCode: 'join silver-tiger', number: SANDBOX } });
    expect(res.body.error.message).toContain('"join silver-tiger"');
    expect(await WhatsAppMessage.findOne({ to: PHONE }).lean()).toMatchObject({ kind: 'otp', status: 'failed', errorCode: 63015 });

    fake.onSend = { status: 'sent' };
    await startLogin(PHONE).expect(200);
  });

  it('rejects numbers that cannot be on WhatsApp before sending anything', async () => {
    const res = await startLogin('+91 12345 67890').expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(fake.sent).toHaveLength(0);
  });

  it('is unavailable when the server has no WhatsApp', async () => {
    setWhatsAppForTests({ client: null, mode: 'sandbox' });
    const res = await startLogin(PHONE).expect(503);
    expect(res.body.error.code).toBe('WHATSAPP_UNAVAILABLE');
  });

  it('will not sign up with an email that already has an account', async () => {
    const { email } = await registerAgent(app());
    await startLogin(PHONE).expect(200);
    const verify = await request(app()).post('/api/auth/whatsapp/verify').send({ phone: PHONE, code: fake.lastCode(PHONE) }).expect(200);
    const res = await request(app())
      .post('/api/auth/whatsapp/signup')
      .send({ signupToken: verify.body.data.signupToken, name: 'Copy Cat', email, acceptTerms: true })
      .expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });
});

describe('WhatsApp on the profile', () => {
  it('links a number, sets alerts, and unlinks it', async () => {
    const { agent } = await registerAgent(app());
    await agent.post('/api/users/me/whatsapp/start').send({ phone: TYPED }).expect(200);
    const linked = await agent.post('/api/users/me/whatsapp/verify').send({ phone: TYPED, code: fake.lastCode(PHONE) }).expect(200);
    expect(linked.body.data.whatsapp).toEqual({
      phone: PHONE,
      optIn: true,
      optedOut: false,
      prefs: { matchReminders: true, matchResults: true, securityAlerts: true, bonusReminders: true },
    });
    expect(fake.to(PHONE).at(-1)?.body).toContain('now linked');

    const prefs = await agent.patch('/api/users/me/whatsapp').send({ prefs: { matchReminders: false } }).expect(200);
    expect(prefs.body.data.whatsapp.prefs).toEqual({ matchReminders: false, matchResults: true, securityAlerts: true, bonusReminders: true });
    const off = await agent.patch('/api/users/me/whatsapp').send({ optIn: false }).expect(200);
    expect(off.body.data.whatsapp.optIn).toBe(false);

    const gone = await agent.delete('/api/users/me/whatsapp').set('X-Requested-With', 'fetch').expect(200);
    expect(gone.body.data.whatsapp).toMatchObject({ phone: null, optIn: false });
  });

  it('will not link a number that belongs to someone else', async () => {
    const owner = await linkedPlayer();
    const { agent } = await registerAgent(app());
    await agent.post('/api/users/me/whatsapp/start').send({ phone: owner.phone }).expect(200);
    const res = await agent.post('/api/users/me/whatsapp/verify').send({ phone: owner.phone, code: fake.lastCode(owner.phone) }).expect(409);
    expect(res.body.error.code).toBe('PHONE_TAKEN');
  });

  it('keeps WhatsApp when it is the only way to log in', async () => {
    const agent = request.agent(app());
    await agent.post('/api/auth/whatsapp/start').send({ phone: PHONE }).expect(200);
    const verify = await agent.post('/api/auth/whatsapp/verify').send({ phone: PHONE, code: fake.lastCode(PHONE) }).expect(200);
    await agent.post('/api/auth/whatsapp/signup').send({ signupToken: verify.body.data.signupToken, name: 'Phone Only', email: uniqueEmail('wa'), acceptTerms: true }).expect(201);
    const res = await agent.delete('/api/users/me/whatsapp').set('X-Requested-With', 'fetch').expect(422);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('alerts a linked player about a password sign-in, unless they turned that off', async () => {
    const { email, userId, phone } = await linkedPlayer();
    const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    await request(app()).post('/api/auth/login').set('User-Agent', chrome).send({ email, password: STRONG_PASSWORD }).expect(200);
    await vi.waitFor(() => expect(fake.to(phone)).toHaveLength(1));
    expect(fake.to(phone)[0]?.body).toContain('New sign-in to your Gamb account from Chrome on Windows');

    await User.updateOne({ _id: userId }, { $set: { 'whatsapp.prefs.securityAlerts': false } });
    await request(app()).post('/api/auth/login').send({ email, password: STRONG_PASSWORD }).expect(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.to(phone)).toHaveLength(1);
  });
});

describe('Twilio webhooks', () => {
  const inbound = '/api/webhooks/twilio/whatsapp/inbound';
  const status = '/api/webhooks/twilio/whatsapp/status';

  it('STOP and START from WhatsApp turn alerts off and on', async () => {
    setWebhookTokenForTests(HOOK_TOKEN);
    const { userId, phone } = await linkedPlayer();
    const stop = await twilioPost(inbound, { From: `whatsapp:${phone}`, To: `whatsapp:${SANDBOX}`, Body: 'stop', MessageSid: 'SMin1' }).expect(200);
    expect(stop.type).toBe('text/xml');
    expect(stop.text).toContain("You won't get Gamb alerts on WhatsApp any more");
    let u = await User.findById(userId).lean();
    expect(u?.whatsapp.optIn).toBe(false);
    expect(u?.whatsapp.optedOutAt).toBeInstanceOf(Date);
    expect(u?.whatsapp.lastInboundAt).toBeInstanceOf(Date);

    const start = await twilioPost(inbound, { From: `whatsapp:${phone}`, To: `whatsapp:${SANDBOX}`, Body: 'Start', MessageSid: 'SMin2' }).expect(200);
    expect(start.text).toContain('alerts are back on');
    u = await User.findById(userId).lean();
    expect(u?.whatsapp.optIn).toBe(true);
    expect(u?.whatsapp.optedOutAt).toBeNull();
  });

  it('answers a number with no account', async () => {
    setWebhookTokenForTests(HOOK_TOKEN);
    const res = await twilioPost(inbound, { From: `whatsapp:${PHONE}`, To: `whatsapp:${SANDBOX}`, Body: 'hello' }).expect(200);
    expect(res.text).toContain("isn't linked to an account yet");
  });

  it('refuses calls that Twilio did not sign', async () => {
    await twilioPost(inbound, { From: `whatsapp:${PHONE}`, Body: 'STOP' }).expect(503); // no auth token on the server
    setWebhookTokenForTests(HOOK_TOKEN);
    await twilioPost(inbound, { From: `whatsapp:${PHONE}`, Body: 'STOP' }, 'someone-elses-token-0123').expect(403);
    await request(app()).post(inbound).type('form').send({ From: `whatsapp:${PHONE}`, Body: 'STOP' }).expect(403);
  });

  it('status callbacks move a message forward, never back', async () => {
    setWebhookTokenForTests(HOOK_TOKEN);
    await WhatsAppMessage.create({ to: PHONE, kind: 'test', status: 'sent', providerSid: 'SMcb1' });
    const statusOf = async () => (await WhatsAppMessage.findOne({ providerSid: 'SMcb1' }).lean())?.status;
    await twilioPost(status, { MessageSid: 'SMcb1', MessageStatus: 'delivered' }).expect(204);
    expect(await statusOf()).toBe('delivered');
    await twilioPost(status, { MessageSid: 'SMcb1', MessageStatus: 'sent' }).expect(204);
    expect(await statusOf()).toBe('delivered');
    await twilioPost(status, { MessageSid: 'SMcb1', MessageStatus: 'read' }).expect(204);
    expect(await statusOf()).toBe('read');
    await twilioPost(status, { MessageSid: 'SMunknown', MessageStatus: 'read' }).expect(204);
  });
});

describe('match alerts', () => {
  // Only the fields the alerts read; the unique keys keep the indexes happy.
  async function seedMatch(status: string, startTime: Date): Promise<Types.ObjectId> {
    const _id = new Types.ObjectId();
    await Match.collection.insertOne({
      _id,
      providerRef: { provider: 'test', id: _id.toString() },
      title: 'India vs Australia, 1st T20I',
      teams: [{ name: 'India' }, { name: 'Australia' }],
      status,
      startTime,
    });
    return _id;
  }

  async function seedBet(userId: string, matchId: Types.ObjectId, status: string, stake: number, payout = 0): Promise<void> {
    await Bet.collection.insertOne({ userId: new Types.ObjectId(userId), idempotencyKey: randomUUID(), status, stake, payout, legs: [{ matchId }] });
  }

  it('reminds players with open predictions shortly before the start, once', async () => {
    const soon = await seedMatch('UPCOMING', new Date(Date.now() + 20 * 60_000));
    const later = await seedMatch('UPCOMING', new Date(Date.now() + 3 * 3600_000));
    const a = await linkedPlayer();
    const muted = await linkedPlayer({ matchReminders: false });
    const noWhatsApp = await registerAgent(app());
    await seedBet(a.userId, soon, 'ACCEPTED', 100_00);
    await seedBet(a.userId, soon, 'PENDING_DELAY', 50_00);
    await seedBet(a.userId, later, 'ACCEPTED', 50_00);
    await seedBet(muted.userId, soon, 'ACCEPTED', 100_00);
    await seedBet(noWhatsApp.userId, soon, 'ACCEPTED', 100_00);

    expect(await sendMatchReminders()).toBe(1);
    expect(fake.to(a.phone)).toHaveLength(1);
    expect(fake.to(a.phone)[0]?.body).toMatch(/Reminder: India vs Australia, 1st T20I starts at .+ IST\. You have 2 open predictions on this match\./);
    expect(fake.to(a.phone)[0]?.body).toContain(`/matches/${soon.toString()}`);
    expect(fake.to(muted.phone)).toHaveLength(0);

    await sendMatchReminders();
    expect(fake.to(a.phone)).toHaveLength(1);
  });

  it('sums up each player’s settled predictions when a match finishes', async () => {
    const matchId = await seedMatch('COMPLETED', new Date(Date.now() - 4 * 3600_000));
    const a = await linkedPlayer();
    await seedBet(a.userId, matchId, 'WON', 100_00, 250_00); // +150
    await seedBet(a.userId, matchId, 'LOST', 50_00); // -50
    await seedBet(a.userId, matchId, 'VOID', 30_00, 30_00); // 0

    await onMatchChangeWhatsApp({ matchId: matchId.toString(), statusFrom: 'LIVE', statusTo: 'COMPLETED' } as MatchChange);
    const sent = fake.to(a.phone);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatch(/Your predictions on India vs Australia, 1st T20I are settled: 3 in total, with a net result of \+100\.00 play tokens\. Your balance is [\d,]+\.\d{2} play tokens\./);

    // A later sync of the same finished match sends nothing new.
    await onMatchChangeWhatsApp({ matchId: matchId.toString(), statusFrom: 'COMPLETED', statusTo: 'COMPLETED' } as MatchChange);
    await sendMatchResults(matchId.toString());
    expect(fake.to(a.phone)).toHaveLength(1);
  });

  it('waits while predictions on the match are still open', async () => {
    const calls: Array<[string, number, number]> = [];
    setResultsScheduler((id, delay, attempt) => {
      calls.push([id, delay, attempt]);
      return Promise.resolve();
    });
    const matchId = await seedMatch('COMPLETED', new Date(Date.now() - 3600_000));
    const a = await linkedPlayer();
    await seedBet(a.userId, matchId, 'ACCEPTED', 100_00);
    expect(await sendMatchResults(matchId.toString(), 0)).toEqual({ queued: 0, retry: true });
    expect(calls).toEqual([[matchId.toString(), 15 * 60_000, 1]]);
    expect(fake.sent).toHaveLength(0);
  });

  it('tells opted-in players their daily bonus is ready, once per bonus', async () => {
    const a = await linkedPlayer();
    const muted = await linkedPlayer({ bonusReminders: false });
    const entries = [
      { userId: a.userId, dedupeKey: `bonus:${a.userId}:2026-12-14` },
      { userId: muted.userId, dedupeKey: `bonus:${muted.userId}:2026-12-14` },
    ];
    expect(await alertBonusReady(entries)).toBe(1);
    await alertBonusReady(entries);
    expect(fake.to(a.phone)).toHaveLength(1);
    expect(fake.to(a.phone)[0]?.body).toContain('daily bonus');
    expect(fake.to(muted.phone)).toHaveLength(0);
  });

  it('respects a player who replied STOP', async () => {
    const soon = await seedMatch('TOSS', new Date(Date.now() + 10 * 60_000));
    const a = await linkedPlayer();
    await User.updateOne({ _id: a.userId }, { $set: { 'whatsapp.optIn': false, 'whatsapp.optedOutAt': new Date() } });
    await seedBet(a.userId, soon, 'ACCEPTED', 100_00);
    expect(await sendMatchReminders()).toBe(0);
    expect(fake.sent).toHaveLength(0);
  });
});

describe('admin WhatsApp panel', () => {
  it('shows the setup, creates the templates, and sends a test message', async () => {
    const agent = await adminAgent();
    await linkedPlayer();
    const status = await agent.get('/api/admin/whatsapp').expect(200);
    expect(status.body.data).toMatchObject({
      mode: 'sandbox',
      configured: true,
      active: true,
      players: { linked: 1, optedIn: 1 },
      setup: {
        from: SANDBOX,
        sandboxJoinCode: 'join silver-tiger',
        webhooks: {
          inbound: 'https://api.example.test/api/webhooks/twilio/whatsapp/inbound',
          status: 'https://api.example.test/api/webhooks/twilio/whatsapp/status',
        },
      },
    });
    expect(status.body.data.templates.map((t: { status: string }) => t.status)).toEqual(Array(6).fill('missing'));

    const reason = 'Create the WhatsApp templates';
    const created = await agent.post('/api/admin/whatsapp/templates').send({ submit: false, reason }).expect(200);
    expect(created.body.data.templates.map((t: { name: string; status: string }) => [t.name, t.status])).toEqual([
      ['gamb_login_code', 'unsubmitted'],
      ['gamb_whatsapp_linked', 'unsubmitted'],
      ['gamb_security_alert', 'unsubmitted'],
      ['gamb_match_reminder', 'unsubmitted'],
      ['gamb_match_results', 'unsubmitted'],
      ['gamb_daily_bonus', 'unsubmitted'],
    ]);
    expect(fake.contents.find((c) => c.friendlyName === 'gamb_login_code')?.types).toHaveProperty('whatsapp/authentication');
    await agent.post('/api/admin/whatsapp/templates').send({ submit: false, reason }).expect(200);
    expect(fake.contents).toHaveLength(6);

    const refused = await agent.post('/api/admin/whatsapp/templates').send({ submit: true, reason: 'Send them for approval' }).expect(422);
    expect(refused.body.error.code).toBe('INVALID_STATE');

    const test = await agent.post('/api/admin/whatsapp/test').send({ phone: TYPED, reason: 'Check that WhatsApp works' }).expect(200);
    expect(test.body.data).toMatchObject({ to: '+91 98•••••210', status: 'sent' });
    expect(fake.to(PHONE)[0]?.body).toContain('Test message from Gamb');

    const after = await agent.get('/api/admin/whatsapp').expect(200);
    expect(after.body.data.recent[0]).toMatchObject({ kind: 'test', to: '+91 98•••••210', status: 'sent' });
    expect(after.body.data.last24h.sent).toBe(1);
    expect(await AuditLog.countDocuments({ action: /^whatsapp\./ })).toBe(3);
  });

  it('is for staff only', async () => {
    const { agent } = await registerAgent(app());
    await agent.get('/api/admin/whatsapp').expect(401);
  });

  it('switches WhatsApp login off from the settings', async () => {
    const agent = await adminAgent();
    const whatsapp = { enabled: true, loginOtp: false, matchReminders: true, matchResults: true, securityAlerts: true, bonusReminders: true, reminderLeadMinutes: 60 };
    await agent.patch('/api/admin/settings').send({ whatsapp, reason: 'Pause WhatsApp login' }).expect(200);
    expect((await agent.get('/api/admin/settings').expect(200)).body.data.whatsapp).toEqual(whatsapp);
    expect((await request(app()).get('/api/status').expect(200)).body.data.whatsapp.loginEnabled).toBe(false);
    await startLogin(PHONE).expect(503);
    // Sent whole: one switch alone is refused.
    await agent.patch('/api/admin/settings').send({ whatsapp: { enabled: false }, reason: 'Only one switch' }).expect(400);
  });

  it('live mode: approved templates carry the messages', async () => {
    setWhatsAppForTests({ client: fake, mode: 'live' });
    const agent = await adminAgent();
    const submitted = await agent.post('/api/admin/whatsapp/templates').send({ submit: true, reason: 'Send them for approval' }).expect(200);
    expect(submitted.body.data.templates.every((t: { status: string }) => t.status === 'received')).toBe(true);

    fake.approveAll();
    invalidateTemplateCache();
    await startLogin(PHONE).expect(200);
    const otp = fake.to(PHONE)[0];
    expect(otp?.contentSid).toBe(fake.contents.find((c) => c.friendlyName === 'gamb_login_code')?.sid);
    expect(otp?.contentVariables?.['1']).toMatch(/^\d{6}$/);
    expect(otp?.body).toBeUndefined();
    expect(await WhatsAppMessage.findOne({ to: PHONE }).lean()).toMatchObject({ via: 'template' });
  });
});
