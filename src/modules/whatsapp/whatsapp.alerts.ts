import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { FINISHED_STATUSES } from '../../providers/cricket/types.js';
import { formatTokens } from '../../utils/money.js';
import type { ClientInfo } from '../auth/session.service.js';
import { Bet, OPEN_BET_STATUSES, SETTLED_BET_STATUSES } from '../bets/bet.model.js';
import { Match, type IMatch } from '../matches/match.model.js';
import type { MatchChange } from '../matches/matchEvents.js';
import { getSettings } from '../settings/settings.service.js';
import { User, type IUser } from '../users/user.model.js';
import { getWalletSummary } from '../wallet/wallet.service.js';
import { alertAllowed, queueWhatsApp, whatsappActive, whatsappConfigured } from './whatsapp.service.js';

/** Players are in India: times in messages are IST. */
const TZ = 'Asia/Kolkata';

export function formatIst(d: Date, withDate = true): string {
  const opts: Intl.DateTimeFormatOptions = withDate
    ? { timeZone: TZ, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }
    : { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true };
  return `${new Intl.DateTimeFormat('en-IN', opts).format(d)} IST`;
}

/** "Chrome on Windows" from a user agent. Rough on purpose: it only has to be recognisable. */
export function deviceLabel(ua: string | null): string {
  if (!ua) return 'a new device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /SamsungBrowser/.test(ua)
        ? 'Samsung Internet'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : null;
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'a new device';
}

const signedTokens = (units: number): string => `${units >= 0 ? '+' : '-'}${formatTokens(Math.abs(units))}`;

function matchName(m: Pick<IMatch, 'title' | 'teams'>): string {
  const name = m.title?.trim() || `${m.teams[0]?.name ?? 'Team A'} vs ${m.teams[1]?.name ?? 'Team B'}`;
  return name.length > 80 ? `${name.slice(0, 77)}...` : name;
}

const matchLink = (matchId: string): string => `${env.USER_APP_URL.replace(/\/$/, '')}/matches/${matchId}`;

type AlertUser = Pick<IUser, '_id' | 'phone'> & { whatsapp?: Partial<IUser['whatsapp']> | null };

/** "New sign-in" after a password or Google login. Fire-and-forget: never slows or fails the login. */
export function alertNewSignIn(user: AlertUser, client: ClientInfo): void {
  const phone = user.phone;
  if (!phone || !whatsappConfigured()) return;
  void (async () => {
    const s = await getSettings();
    if (!whatsappActive(s) || !alertAllowed('security', s, user)) return;
    await queueWhatsApp({
      kind: 'security',
      to: phone,
      userId: user._id.toString(),
      vars: { app: env.APP_NAME, device: deviceLabel(client.userAgent), time: formatIst(new Date()), link: `${env.USER_APP_URL.replace(/\/$/, '')}/profile` },
    });
  })().catch((err: unknown) => logger.warn({ err }, 'sign-in alert failed'));
}

/**
 * Reminds players with open predictions on a match that it starts soon (lead time is an admin
 * setting). Runs every few minutes; each player gets one reminder per match.
 */
export async function sendMatchReminders(now = Date.now()): Promise<number> {
  const s = await getSettings();
  if (!whatsappActive(s) || !s.whatsapp.matchReminders) return 0;
  const matches = await Match.find({
    status: { $in: ['UPCOMING', 'TOSS'] },
    // A start time that slipped a little still deserves its reminder.
    startTime: { $gt: new Date(now - 15 * 60_000), $lte: new Date(now + s.whatsapp.reminderLeadMinutes * 60_000) },
  })
    .select('_id title teams startTime')
    .lean();
  let queued = 0;
  for (const m of matches) {
    const counts = await Bet.aggregate<{ _id: Types.ObjectId; n: number }>([
      { $match: { 'legs.matchId': m._id, status: { $in: [...OPEN_BET_STATUSES] } } },
      { $group: { _id: '$userId', n: { $sum: 1 } } },
    ]);
    if (counts.length === 0) continue;
    const open = new Map(counts.map((c) => [c._id.toString(), c.n]));
    const users = await User.find({ _id: { $in: counts.map((c) => c._id) }, phone: { $type: 'string' } }).select('phone whatsapp').lean();
    for (const u of users) {
      if (!u.phone || !alertAllowed('match_reminder', s, u)) continue;
      const userId = u._id.toString();
      await queueWhatsApp({
        kind: 'match_reminder',
        to: u.phone,
        userId,
        vars: { match: matchName(m), time: formatIst(m.startTime, false), count: String(open.get(userId) ?? 1), link: matchLink(m._id.toString()) },
        dedupeKey: `reminder:${m._id.toString()}:${userId}`,
      });
      queued += 1;
    }
  }
  return queued;
}

/** Wait after a match ends before summing up, so settlement has finished. */
export const RESULTS_DELAY_MS = 10 * 60_000;
const RESULTS_RETRY_MS = 15 * 60_000;
const RESULTS_MAX_RETRIES = 3;

type ResultsScheduler = (matchId: string, delayMs: number, attempt: number) => Promise<void>;
/** Default (tests): right away. The worker swaps in a delayed BullMQ job. */
let resultsScheduler: ResultsScheduler = async (matchId, _delayMs, attempt) => {
  await sendMatchResults(matchId, attempt);
};

export function setResultsScheduler(fn: ResultsScheduler): void {
  resultsScheduler = fn;
}

/** Match change handler: a match that just finished gets a results summary a little later. */
export async function onMatchChangeWhatsApp(change: MatchChange): Promise<void> {
  if (!whatsappConfigured()) return;
  const finished = FINISHED_STATUSES.includes(change.statusTo);
  const wasFinished = change.statusFrom !== null && FINISHED_STATUSES.includes(change.statusFrom);
  if (finished && !wasFinished) await resultsScheduler(change.matchId, RESULTS_DELAY_MS, 0);
}

/** Per player: how many predictions on the match settled, the net result, and the balance now. */
export async function sendMatchResults(matchId: string, attempt = 0): Promise<{ queued: number; retry: boolean }> {
  const s = await getSettings();
  if (!whatsappActive(s) || !s.whatsapp.matchResults) return { queued: 0, retry: false };
  const id = new Types.ObjectId(matchId);
  const m = await Match.findById(id).select('title teams').lean();
  if (!m) return { queued: 0, retry: false };
  if (attempt < RESULTS_MAX_RETRIES && (await Bet.exists({ 'legs.matchId': id, status: { $in: [...OPEN_BET_STATUSES] } }))) {
    await resultsScheduler(matchId, RESULTS_RETRY_MS, attempt + 1);
    return { queued: 0, retry: true };
  }
  const risk = { $ifNull: ['$liability', '$stake'] };
  const rows = await Bet.aggregate<{ _id: Types.ObjectId; settled: number; net: number }>([
    { $match: { 'legs.matchId': id, status: { $in: [...SETTLED_BET_STATUSES] } } },
    {
      $group: {
        _id: '$userId',
        settled: { $sum: 1 },
        // A void bet gave the stake back: it neither won nor lost.
        net: { $sum: { $cond: [{ $eq: ['$status', 'VOID'] }, 0, { $subtract: ['$payout', risk] }] } },
      },
    },
  ]);
  if (rows.length === 0) return { queued: 0, retry: false };
  const byUser = new Map(rows.map((r) => [r._id.toString(), r]));
  const users = await User.find({ _id: { $in: rows.map((r) => r._id) }, phone: { $type: 'string' } }).select('phone whatsapp').lean();
  let queued = 0;
  for (const u of users) {
    const r = byUser.get(u._id.toString());
    if (!u.phone || !r || !alertAllowed('match_results', s, u)) continue;
    const userId = u._id.toString();
    const wallet = await getWalletSummary(userId);
    await queueWhatsApp({
      kind: 'match_results',
      to: u.phone,
      userId,
      vars: { match: matchName(m), settled: String(r.settled), net: signedTokens(r.net), balance: formatTokens(wallet.balance), link: matchLink(matchId) },
      dedupeKey: `results:${matchId}:${userId}`,
    });
    queued += 1;
  }
  return { queued, retry: false };
}

/** Daily bonus ready, for players who linked WhatsApp. `dedupeKeys` keep it to one per claim. */
export async function alertBonusReady(entries: Array<{ userId: string; dedupeKey: string }>): Promise<number> {
  if (entries.length === 0 || !whatsappConfigured()) return 0;
  const s = await getSettings();
  if (!whatsappActive(s) || !s.whatsapp.bonusReminders) return 0;
  const keyOf = new Map(entries.map((e) => [e.userId, e.dedupeKey]));
  const users = await User.find({ _id: { $in: entries.map((e) => new Types.ObjectId(e.userId)) }, phone: { $type: 'string' } }).select('phone whatsapp').lean();
  let queued = 0;
  for (const u of users) {
    const userId = u._id.toString();
    if (!u.phone || !alertAllowed('bonus', s, u)) continue;
    await queueWhatsApp({
      kind: 'bonus',
      to: u.phone,
      userId,
      vars: { amount: formatTokens(s.dailyBonus), app: env.APP_NAME, link: `${env.USER_APP_URL.replace(/\/$/, '')}/wallet` },
      dedupeKey: `wa-${keyOf.get(userId) ?? `bonus:${userId}`}`,
    });
    queued += 1;
  }
  return queued;
}
