import { type Types } from 'mongoose';
import { deriveInnings } from '../../providers/cricket/derive.js';
import { FINISHED_STATUSES, type BallEvent, type Innings, type ProviderMatch, type TeamRef } from '../../providers/cricket/types.js';
import { publish } from '../../realtime/bus.js';
import { Series, Team } from './catalog.models.js';
import { computeCurrentState } from './liveState.js';
import { cacheLiveView } from './matchCache.js';
import { dispatchMatchChange, type MatchChange } from './matchEvents.js';
import { BallEventModel, Match, type IBallEvent, type IMatch, type PenaltyMark } from './match.model.js';
import { toBallView, toLiveView } from './match.views.js';

const MAX_BALL_EVENTS_PER_SYNC = 12;

export async function upsertTeams(teams: readonly TeamRef[]): Promise<void> {
  await Team.bulkWrite(
    teams.map((t) => ({
      updateOne: {
        filter: { key: t.key },
        update: {
          $setOnInsert: { key: t.key, name: t.name, aliases: [] },
          $set: { shortName: t.shortName, ...(t.logoUrl ? { logoUrl: t.logoUrl } : {}) },
        },
        upsert: true,
      },
    })),
  );
}

async function resolveSeriesId(pm: ProviderMatch): Promise<Types.ObjectId | null> {
  if (!pm.seriesProviderId) return null;
  const series = await Series.findOneAndUpdate(
    { 'providerRef.provider': pm.source, 'providerRef.id': pm.seriesProviderId },
    {
      $setOnInsert: {
        name: pm.seriesName ?? 'Series',
        startDate: null,
        endDate: null,
        fixtureCounts: { odi: 0, t20: 0, test: 0, total: 0 },
        squadsAnnounced: 0,
        isShadow: false,
      },
      $set: { lastSyncedAt: new Date() },
    },
    { upsert: true, new: true, lean: true },
  );
  return series?._id ?? null;
}

/** Score-only feeds have no batting/bowling lines; fill them from ball-by-ball when we have it. */
function composeInnings(pm: ProviderMatch, scorecard: Innings[] | undefined, balls: readonly BallEvent[]): Innings[] {
  const base = scorecard && scorecard.length >= pm.innings.length ? scorecard : pm.innings;
  if (balls.length === 0) return base;
  return base.map((inn) => {
    if (inn.batting.length > 0) return inn;
    const own = balls.filter((b) => b.innings === inn.number);
    if (own.length === 0) return inn;
    const d = deriveInnings(own);
    return { ...inn, extras: d.extras, batting: d.batting, bowling: d.bowling, fallOfWickets: d.fallOfWickets };
  });
}

function fingerprint(m: Pick<IMatch, 'status' | 'statusText' | 'innings' | 'toss' | 'result'>): string {
  return JSON.stringify([m.status, m.statusText, m.innings.map((i) => [i.runs, i.wickets, i.balls, i.isComplete]), m.toss, m.result]);
}

async function insertNewBalls(matchId: Types.ObjectId, balls: readonly BallEvent[]): Promise<IBallEvent[]> {
  if (balls.length === 0) return [];
  const maxSeq = await BallEventModel.aggregate<{ _id: number; seq: number }>([
    { $match: { matchId } },
    { $group: { _id: '$innings', seq: { $max: '$seq' } } },
  ]);
  const seen = new Map(maxSeq.map((r) => [r._id, r.seq]));
  const fresh = balls.filter((b) => b.seq > (seen.get(b.innings) ?? 0));
  if (fresh.length === 0) return [];
  try {
    const docs = await BallEventModel.insertMany(
      fresh.map((b) => ({ ...b, matchId })),
      { ordered: false },
    );
    return docs.map((d) => d.toObject());
  } catch (err) {
    // A concurrent sync inserted some of the same balls; the unique index kept them single. Re-read.
    if ((err as { code?: number }).code !== 11000) throw err;
    return BallEventModel.find({ matchId, $or: fresh.map((b) => ({ innings: b.innings, seq: b.seq })) }).lean();
  }
}

/** Feeds fill in or correct recent deliveries (the catcher of a wicket, a miskeyed run): re-check the last four overs of each innings. */
const REVISE_WINDOW = 24;
const REVISABLE = ['over', 'ballInOver', 'batterId', 'batterName', 'nonStrikerId', 'bowlerId', 'bowlerName', 'runsBat', 'extras', 'totalRuns', 'isLegal', 'isBoundary', 'wicket', 'commentary', 'scoreAfter'] as const;

/** Stable JSON: keys sorted, null and undefined fields dropped (the store may keep one as the other). */
const canon = (v: unknown): string =>
  JSON.stringify(v ?? null, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>)
            .filter(([, y]) => y !== null && y !== undefined)
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );

/** Updates stored balls among the last few of each innings whose details the provider has since changed. */
async function reviseRecentBalls(matchId: Types.ObjectId, balls: readonly BallEvent[]): Promise<IBallEvent[]> {
  const byInnings = new Map<number, BallEvent[]>();
  for (const b of balls) byInnings.set(b.innings, [...(byInnings.get(b.innings) ?? []), b]);
  const recent = [...byInnings.values()].flatMap((list) => [...list].sort((a, b) => a.seq - b.seq).slice(-REVISE_WINDOW));
  if (recent.length === 0) return [];
  const incoming = new Map(recent.map((b) => [`${b.innings}:${b.seq}`, b]));
  const stored = await BallEventModel.find({ matchId, $or: recent.map((b) => ({ innings: b.innings, seq: b.seq })) }).lean();
  const revised: IBallEvent[] = [];
  for (const s of stored) {
    const b = incoming.get(`${s.innings}:${s.seq}`);
    if (!b) continue;
    const patch = Object.fromEntries(REVISABLE.filter((f) => canon(s[f]) !== canon(b[f])).map((f) => [f, b[f] ?? null]));
    if (Object.keys(patch).length === 0) continue;
    const doc = await BallEventModel.findOneAndUpdate({ _id: s._id }, { $set: patch }, { new: true, lean: true });
    if (doc) revised.push(doc);
  }
  return revised;
}

/**
 * Notes penalty runs the scorecard has but no delivery carries, with the window of balls they
 * appeared in (since the previous snapshot), so a market over a span of overs can tell whether
 * they fall inside it. `before` is null when there's no history to go on: then "any time so far".
 */
async function trackUnplacedPenalty(
  matchId: Types.ObjectId,
  innings: readonly Innings[],
  before: { marks: PenaltyMark[]; balls: Map<number, number> } | null,
): Promise<PenaltyMark[]> {
  const marks = [...(before?.marks ?? [])];
  if (marks.length === 0 && !innings.some((i) => (i.extras?.penalty ?? 0) > 0)) return marks;
  const placed = new Map(
    (
      await BallEventModel.aggregate<{ _id: number; runs: number }>([
        { $match: { matchId } },
        { $group: { _id: '$innings', runs: { $sum: '$extras.penalty' } } },
      ])
    ).map((r) => [r._id, r.runs]),
  );
  for (const inn of innings) {
    const unplaced = Math.max(0, (inn.extras?.penalty ?? 0) - (placed.get(inn.number) ?? 0));
    const noted = marks.filter((x) => x.innings === inn.number).reduce((s, x) => s + x.runs, 0);
    if (unplaced > noted) {
      const from = Math.min(before?.balls.get(inn.number) ?? 0, inn.balls);
      marks.push({ innings: inn.number, from, to: inn.balls, runs: unplaced - noted });
    }
    // Put on a delivery after all, or taken back: drop the newest first.
    for (let i = marks.length - 1, extra = noted - unplaced; i >= 0 && extra > 0; i--) {
      const x = marks[i];
      if (x?.innings !== inn.number) continue;
      const cut = Math.min(extra, x.runs);
      marks[i] = { ...x, runs: x.runs - cut };
      extra -= cut;
    }
  }
  return marks.filter((x) => x.runs > 0);
}

/**
 * Applies one provider snapshot. Idempotent: syncing the same snapshot twice changes nothing
 * except lastSyncedAt. Emits realtime events and match-change handlers only for real changes.
 */
export async function syncMatch(pm: ProviderMatch, opts: { balls?: BallEvent[]; scorecard?: Innings[] } = {}): Promise<MatchChange | null> {
  const balls = opts.balls ?? [];
  await upsertTeams(pm.teams);
  const existing = await Match.findOne({ 'providerRef.provider': pm.source, 'providerRef.id': pm.providerId });
  const now = new Date();
  const innings = composeInnings(pm, opts.scorecard, balls);
  const finished = FINISHED_STATUSES.includes(pm.status);

  const next = {
    title: pm.title,
    matchLabel: pm.matchLabel,
    seriesName: pm.seriesName,
    format: pm.format,
    scheduledOvers: pm.scheduledOvers,
    teams: pm.teams,
    venue: pm.venue,
    startTime: pm.startTime,
    startTimeConfirmed: pm.startTimeConfirmed,
    status: pm.status,
    statusText: pm.statusText,
    toss: pm.toss ?? existing?.toss ?? null,
    innings,
    result: pm.result,
    capabilities: pm.capabilities,
  };
  const before = existing ? fingerprint(existing) : null;
  const changed = before !== fingerprint(next);

  const doc = existing ?? new Match({ providerRef: { provider: pm.source, id: pm.providerId }, source: pm.source, bettingEnabled: !pm.teams.some((t) => t.key === 'tbc') });
  const statusFrom = existing?.status ?? null;
  const tossChanged = JSON.stringify(existing?.toss ?? null) !== JSON.stringify(next.toss);
  const resultChanged = JSON.stringify(existing?.result ?? null) !== JSON.stringify(next.result);
  const completedBefore = new Set((existing?.innings ?? []).filter((i) => i.isComplete).map((i) => i.number));
  const wasStale = existing?.stale ?? false;
  // Matches synced before penalty windows were tracked have no history to measure from.
  const penaltyBefore = existing?.penaltyMarks ? { marks: existing.penaltyMarks, balls: new Map(existing.innings.map((i) => [i.number, i.balls])) } : null;

  doc.set(next);
  doc.seriesId = doc.seriesId ?? (await resolveSeriesId(pm));
  doc.lastSyncedAt = now;
  doc.stale = false;
  if (pm.status !== 'UPCOMING' && !doc.startedAt) doc.startedAt = now;
  if (finished && !doc.endedAt) doc.endedAt = now;

  const newBalls = await insertNewBalls(doc._id, balls);
  const revised = existing ? await reviseRecentBalls(doc._id, balls) : [];
  doc.penaltyMarks = await trackUnplacedPenalty(doc._id, innings, penaltyBefore);
  if (changed || newBalls.length > 0 || !existing) {
    doc.currentState = computeCurrentState(innings, balls, existing?.currentState?.winProbabilityBps ?? null);
  }
  await doc.save();
  const saved = doc.toObject();
  const matchId = saved._id.toString();
  // Corrected deliveries replace the copies viewers already have (same id).
  for (const b of revised.slice(-MAX_BALL_EVENTS_PER_SYNC)) await publish('match.ball', { matchId, ball: toBallView(b) });

  if (!changed && newBalls.length === 0 && existing) {
    if (wasStale) await publish('match.stale', { matchId, stale: false });
    return wasStale
      ? { matchId, match: saved, created: false, statusFrom, statusTo: saved.status, newBalls: [], scoreChanged: false, tossChanged: false, resultChanged: false, inningsCompleted: [], staleChanged: false }
      : null;
  }

  const view = toLiveView(saved);
  await cacheLiveView(view);
  await publish('match.updated', { matchId, view });
  for (const b of newBalls.slice(-MAX_BALL_EVENTS_PER_SYNC)) await publish('match.ball', { matchId, ball: toBallView(b) });
  if (statusFrom !== saved.status) await publish('match.status', { matchId, from: statusFrom, to: saved.status });
  if (wasStale) await publish('match.stale', { matchId, stale: false });

  const change: MatchChange = {
    matchId,
    match: saved,
    created: !existing,
    statusFrom,
    statusTo: saved.status,
    newBalls,
    scoreChanged: changed,
    tossChanged,
    resultChanged,
    inningsCompleted: innings.filter((i) => i.isComplete && !completedBefore.has(i.number)).map((i) => i.number),
    staleChanged: wasStale ? false : null,
  };
  await dispatchMatchChange(change);
  return change;
}

/** A successful provider poll with no changes still proves the data is fresh. */
export async function touchSynced(source: 'live' | 'replay', providerIds: string[]): Promise<void> {
  if (providerIds.length === 0) return;
  const filter = { 'providerRef.provider': source, 'providerRef.id': { $in: providerIds } };
  const reviving = await Match.find({ ...filter, stale: true }).select('_id').lean();
  await Match.updateMany(filter, { $set: { lastSyncedAt: new Date(), stale: false } });
  for (const m of reviving) {
    const doc = await Match.findById(m._id).lean();
    if (!doc) continue;
    const matchId = doc._id.toString();
    await cacheLiveView(toLiveView(doc));
    await publish('match.stale', { matchId, stale: false });
    await dispatchMatchChange({ matchId, match: doc, created: false, statusFrom: doc.status, statusTo: doc.status, newBalls: [], scoreChanged: false, tossChanged: false, resultChanged: false, inningsCompleted: [], staleChanged: false });
  }
}

/** In-progress matches not refreshed within the threshold are flagged stale (in-play markets suspend). */
export async function markStaleMatches(thresholdMs: number): Promise<string[]> {
  const cutoff = new Date(Date.now() - thresholdMs);
  const stale = await Match.find({ status: { $in: ['TOSS', 'LIVE', 'INNINGS_BREAK', 'RAIN_DELAY'] }, stale: false, lastSyncedAt: { $lt: cutoff } }).lean();
  const ids: string[] = [];
  for (const m of stale) {
    const res = await Match.updateOne({ _id: m._id, stale: false }, { $set: { stale: true } });
    if (res.modifiedCount !== 1) continue;
    const doc = { ...m, stale: true };
    const matchId = m._id.toString();
    ids.push(matchId);
    await cacheLiveView(toLiveView(doc));
    await publish('match.stale', { matchId, stale: true });
    await dispatchMatchChange({ matchId, match: doc, created: false, statusFrom: m.status, statusTo: m.status, newBalls: [], scoreChanged: false, tossChanged: false, resultChanged: false, inningsCompleted: [], staleChanged: true });
  }
  return ids;
}
