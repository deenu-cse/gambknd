import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { getRedis } from '../config/redis.js';
import { reevaluateMatch } from '../modules/markets/engine.js';
import { Match } from '../modules/matches/match.model.js';
import { applyLineup } from '../modules/matches/players.service.js';
import { markStaleMatches, syncMatch, touchSynced } from '../modules/matches/sync.service.js';
import { getSettings } from '../modules/settings/settings.service.js';
import { getCricApiProvider, getHitBudget, getReplayProvider, getReplayStore, getSportmonksProvider, liveProviderName, ProviderError } from '../providers/cricket/index.js';
import type { LiveFixture, SportmonksProvider } from '../providers/cricket/live/sportmonksProvider.js';
import { IN_PROGRESS_STATUSES, type Innings } from '../providers/cricket/types.js';

const KEYS = {
  replayFp: 'poll:fp:replay',
  liveFp: 'poll:fp:live',
  liveNext: 'poll:live:next',
  fixturesNext: 'poll:live:fixtures-next',
  lastTick: 'poll:last-tick',
  smFp: 'poll:fp:sm',
  smNext: 'poll:sm:next',
  smFixturesNext: 'poll:sm:fixtures-next',
  smFeed: 'poll:sm:feed',
  smDetailNext: 'poll:sm:detail-next',
  smChecked: 'poll:sm:checked',
};
/** Finished or newly listed matches fetched in full per fixture sync (each is one call). */
const MAX_SM_FULL_FETCHES = 10;
/** Matches refreshed one by one through fixtures/{id} between two livescores calls. */
const MAX_SM_DETAILS_PER_TICK = 2;
/** A match not yet started is looked up at most this often outside the live feed. */
const SM_PREMATCH_CHECK_MS = 60_000;
/** Matches are followed from this long before their start: the toss is usually 30 minutes before. */
const SM_WATCH_BEFORE_START_MS = 45 * 60_000;
const MAX_LIVE_DETAILS_PER_TICK = 10;

/** Moves replay sessions forward and syncs every replay match whose state changed. */
export async function replayTick(now = Date.now()): Promise<number> {
  const store = getReplayStore();
  const provider = getReplayProvider();
  const redis = getRedis();
  await store.advanceAll(now);
  const sessions = await store.list(100);
  const prev = await redis.hgetall(KEYS.replayFp);
  const unchanged: string[] = [];
  let synced = 0;
  for (const s of sessions) {
    // Simulated outage: no fetch, no touch, so the match goes stale and in-play markets suspend.
    if (s.outage) continue;
    const fp = [s.status, s.cursor, s.pauseReason ?? '', s.abandoned ? 'A' : ''].join('|');
    if (prev[s.providerId] === fp) {
      if (s.status !== 'finished') unchanged.push(s.providerId);
      continue;
    }
    try {
      const [match, balls] = await Promise.all([provider.getMatchDetail(s.providerId), provider.getBallByBall(s.providerId)]);
      await syncMatch(match, { balls });
      await redis.hset(KEYS.replayFp, s.providerId, fp);
      synced += 1;
    } catch (err) {
      logger.error({ err, providerId: s.providerId }, 'replay sync failed');
    }
  }
  await touchSynced('replay', unchanged);
  return synced;
}

async function syncLiveFixtures(now: number): Promise<void> {
  const live = getCricApiProvider();
  const redis = getRedis();
  if (!live || now < Number((await redis.get(KEYS.fixturesNext)) ?? 0)) return;
  await redis.set(KEYS.fixturesNext, String(now + env.FIXTURE_SYNC_MS));
  for (const m of await live.getMatches()) await syncMatch(m);
}

/**
 * Live CricAPI polling. One `cricScore` call detects changes across every match; detail,
 * ball-by-ball and scorecard calls are spent only on matches that changed. The interval adapts
 * to the remaining daily hit budget (API_CONTRACT §6).
 */
export async function liveTick(now = Date.now()): Promise<void> {
  const settings = await getSettings();
  if (settings.providerMode !== 'live') return;
  if (liveProviderName() === 'sportmonks') {
    const sm = getSportmonksProvider();
    if (sm) await sportmonksTick(sm, now);
    return;
  }
  const live = getCricApiProvider();
  if (!live) return;
  const redis = getRedis();
  const budget = getHitBudget();
  try {
    await syncLiveFixtures(now);
    if (now < Number((await redis.get(KEYS.liveNext)) ?? 0)) return;

    const ticks = await live.getLiveScore();
    const prev = await redis.hgetall(KEYS.liveFp);
    const known = new Set(
      (await Match.find({ source: 'live', 'providerRef.id': { $in: ticks.map((t) => t.providerId) } }).select('providerRef.id').lean()).map((m) => m.providerRef.id),
    );
    const changed = ticks.filter((t) => prev[t.providerId] !== t.fingerprint && (t.phase !== 'fixture' || known.has(t.providerId)));
    const caps = live.capabilities();

    for (const t of changed.slice(0, MAX_LIVE_DETAILS_PER_TICK)) {
      const detail = await live.getMatchDetail(t.providerId);
      const inPlay = IN_PROGRESS_STATUSES.includes(detail.status);
      const balls = caps.ballByBall && detail.capabilities.ballByBall && inPlay ? await live.getBallByBall(t.providerId) : [];
      const wantCard = caps.scorecard && (detail.status === 'COMPLETED' || detail.status === 'INNINGS_BREAK');
      const scorecard: Innings[] | undefined = wantCard ? await live.getScorecard(t.providerId) : undefined;
      await syncMatch(detail, { balls, ...(scorecard ? { scorecard } : {}) });
      await redis.hset(KEYS.liveFp, t.providerId, t.fingerprint);
    }
    const confirmed = ticks.filter((t) => t.phase === 'live' && prev[t.providerId] === t.fingerprint).map((t) => t.providerId);
    await touchSynced('live', confirmed);

    const liveCount = ticks.filter((t) => t.phase === 'live').length;
    const interval = liveCount > 0 ? await budget.recommendedIntervalMs(1 + liveCount * (caps.ballByBall ? 2 : 1), env.LIVE_POLL_MIN_MS) : env.UPCOMING_POLL_MS;
    await redis.set(KEYS.liveNext, String(now + interval));
  } catch (err) {
    if (err instanceof ProviderError) {
      const backoff = err.kind === 'BUDGET_EXHAUSTED' ? (await budget.usage()).resetsAt.getTime() - now : err.kind === 'CIRCUIT_OPEN' ? 30_000 : 10_000;
      await redis.set(KEYS.liveNext, String(now + Math.max(5_000, backoff)));
      logger.warn({ kind: err.kind, msg: err.message, backoffMs: backoff }, 'live poll skipped');
      return;
    }
    throw err;
  }
}

/**
 * Schedule sync for Sportmonks. Upcoming matches are synced from the list as is; a match that has
 * started or finished since we last stored it is fetched in full, so its scorecard and balls are
 * never replaced by the lighter list data. In-play matches are left to the live loop.
 */
async function syncSportmonksFixtures(sm: SportmonksProvider, now: number): Promise<void> {
  const redis = getRedis();
  if (now < Number((await redis.get(KEYS.smFixturesNext)) ?? 0)) return;
  await redis.set(KEYS.smFixturesNext, String(now + env.SPORTMONKS_FIXTURE_SYNC_MS));
  const listed = await sm.getMatches();
  const stored = new Map(
    (await Match.find({ source: 'live', 'providerRef.id': { $in: listed.map((m) => m.providerId) } }).select('providerRef.id status').lean()).map((m) => [m.providerRef.id, m.status]),
  );
  let fullFetches = 0;
  for (const m of listed) {
    const before = stored.get(m.providerId);
    if (m.status === 'UPCOMING' || m.status === 'TOSS') {
      await syncMatch(m);
      continue;
    }
    if (before === m.status || IN_PROGRESS_STATUSES.includes(m.status)) continue;
    if (fullFetches >= MAX_SM_FULL_FETCHES) break;
    fullFetches += 1;
    const full = await sm.getFullMatch(m.providerId);
    await syncMatch(full.match, { balls: full.balls });
  }
}

/**
 * Spreads one endpoint's calls over its hourly limit (Sportmonks reports it per endpoint in the
 * response headers): 2,000/hour allows the 3s floor, the free plan's 180/hour about one call
 * every 22s. Nearly used up → crawl until the window resets.
 */
function paceFor(sm: SportmonksProvider, endpoint: 'livescores' | 'fixtures', callsPerPoll = 1): number {
  const floor = env.SPORTMONKS_LIVE_POLL_MS;
  const rate = sm.rateFor(endpoint);
  if (!rate) return floor;
  if (rate.remaining <= Math.max(3, Math.floor(rate.limit * 0.05))) return Math.max(floor, 5 * 60_000);
  return Math.max(floor, Math.ceil((3_600_000 / rate.limit) * callsPerPoll * 1.1));
}

function backoffFor(err: ProviderError): number {
  return err.kind === 'BUDGET_EXHAUSTED' ? 5 * 60_000 : err.kind === 'CIRCUIT_OPEN' ? 30_000 : 5_000;
}

async function syncIfChanged(f: LiveFixture, prev: Record<string, string>): Promise<boolean> {
  if (prev[f.tick.providerId] === f.tick.fingerprint) return false;
  await syncMatch(f.match, { balls: f.balls });
  if (f.squads.length > 0) {
    // The XIs are named around the toss: squads switch to them and player markets can open.
    const matchId = await applyLineup({ source: f.match.source, providerId: f.match.providerId }, f.squads);
    if (matchId) await reevaluateMatch(matchId).catch((err: unknown) => logger.warn({ err, matchId }, 'markets not re-evaluated after the XIs were named'));
  }
  await getRedis().hset(KEYS.smFp, f.tick.providerId, f.tick.fingerprint);
  return true;
}

/**
 * Sportmonks matches the poller must follow closely: anything in progress, and anything due
 * within 45 minutes, so the toss is caught (or past its start time but not started yet, e.g. a
 * delayed toss). `livescores` only lists a match once play is under way, so the toss, a delayed
 * start and the final result can only be seen through fixtures/{id}.
 */
async function watchedSportmonksMatches(now: number): Promise<Array<{ id: string; started: boolean }>> {
  const rows = await Match.find({
    'providerRef.id': /^sm:/,
    $or: [
      { status: { $in: IN_PROGRESS_STATUSES } },
      { status: 'UPCOMING', startTime: { $gte: new Date(now - 6 * 3_600_000), $lte: new Date(now + SM_WATCH_BEFORE_START_MS) } },
    ],
  })
    .select('providerRef.id status')
    .lean();
  return rows.map((m) => ({ id: m.providerRef.id, started: m.status !== 'UPCOMING' }));
}

/**
 * One `livescores` call returns every in-play match with its scorecard and every ball. Only
 * matches whose fingerprint moved are written.
 */
async function pollLivescores(sm: SportmonksProvider, now: number): Promise<void> {
  const redis = getRedis();
  try {
    const fixtures = await sm.getLiveFixtures();
    const prev = await redis.hgetall(KEYS.smFp);
    const unchanged: string[] = [];
    for (const f of fixtures) if (!(await syncIfChanged(f, prev))) unchanged.push(f.tick.providerId);
    await touchSynced('live', unchanged);
    await redis.multi().del(KEYS.smFeed).sadd(KEYS.smFeed, '-', ...fixtures.map((f) => f.tick.providerId)).exec();

    const busy = fixtures.some((f) => f.tick.phase === 'live') || (await watchedSportmonksMatches(now)).length > 0;
    const interval = busy ? paceFor(sm, 'livescores') : env.SPORTMONKS_IDLE_POLL_MS;
    await redis.set(KEYS.smNext, String(now + interval));
    // Detail refreshes land half way between two livescores calls.
    await redis.set(KEYS.smDetailNext, String(now + Math.floor(interval / 2)));
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    await redis.set(KEYS.smNext, String(now + backoffFor(err)));
    logger.warn({ kind: err.kind, msg: err.message }, 'sportmonks livescores poll skipped');
  }
}

/**
 * Between two `livescores` calls, refreshes matches through fixtures/{id}, which has its own
 * hourly limit: first the watched matches the live feed doesn't carry (toss, delayed start, a
 * match that just finished and dropped out), then, on a plan too small for 3-second livescores,
 * the in-play ones too.
 */
async function pollDetails(sm: SportmonksProvider, now: number): Promise<void> {
  const redis = getRedis();
  const watched = await watchedSportmonksMatches(now);
  if (watched.length === 0) return;
  const [feed, checked] = await Promise.all([redis.smembers(KEYS.smFeed), redis.hgetall(KEYS.smChecked)]);
  const inFeed = new Set(feed);
  const missing = watched.filter((w) => !inFeed.has(w.id) && (w.started || now - Number(checked[w.id] ?? 0) >= SM_PREMATCH_CHECK_MS));
  const tight = paceFor(sm, 'livescores') > env.SPORTMONKS_LIVE_POLL_MS;
  const ids = [...missing.map((w) => w.id), ...(tight ? watched.filter((w) => inFeed.has(w.id)).map((w) => w.id) : [])].slice(0, MAX_SM_DETAILS_PER_TICK);
  if (ids.length === 0) return;
  try {
    const prev = await redis.hgetall(KEYS.smFp);
    for (const id of ids) {
      const full = await sm.getFullMatch(id);
      if (!(await syncIfChanged(full, prev))) await touchSynced('live', [id]);
      await redis.hset(KEYS.smChecked, id, String(now));
    }
    await redis.expire(KEYS.smChecked, 86_400);
    await redis.set(KEYS.smDetailNext, String(now + Math.max(paceFor(sm, 'fixtures', ids.length), paceFor(sm, 'livescores'))));
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    await redis.set(KEYS.smDetailNext, String(now + backoffFor(err)));
    logger.warn({ kind: err.kind, msg: err.message }, 'sportmonks detail poll skipped');
  }
}

/**
 * Sportmonks loop: schedule sync, then either the all-matches `livescores` poll or, between two
 * of those, a per-match refresh on the separate `fixtures` budget.
 */
export async function sportmonksTick(sm: SportmonksProvider, now = Date.now()): Promise<void> {
  const redis = getRedis();
  try {
    await syncSportmonksFixtures(sm, now);
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    await redis.set(KEYS.smFixturesNext, String(now + backoffFor(err)));
    logger.warn({ kind: err.kind, msg: err.message }, 'sportmonks fixture sync skipped');
  }
  const [next, detailNext] = (await redis.mget(KEYS.smNext, KEYS.smDetailNext)).map((v) => Number(v ?? 0));
  if (now >= (next ?? 0)) await pollLivescores(sm, now);
  else if (now >= (detailNext ?? 0)) await pollDetails(sm, now);
}

/** One poller heartbeat: replay, live, then the stale-data sweep. */
export async function pollerTick(now = Date.now()): Promise<void> {
  await replayTick(now);
  await liveTick(now);
  const settings = await getSettings();
  await markStaleMatches(settings.staleThresholdMs);
  await getRedis().set(KEYS.lastTick, String(now));
}

export async function pollerStatus(): Promise<{ lastTickAt: Date | null; liveNextAt: Date | null; fixturesNextAt: Date | null }> {
  const sm = liveProviderName() === 'sportmonks';
  const [last, next, fixtures] = await getRedis().mget(KEYS.lastTick, sm ? KEYS.smNext : KEYS.liveNext, sm ? KEYS.smFixturesNext : KEYS.fixturesNext);
  const d = (v: string | null) => (v ? new Date(Number(v)) : null);
  return { lastTickAt: d(last ?? null), liveNextAt: d(next ?? null), fixturesNextAt: d(fixtures ?? null) };
}
