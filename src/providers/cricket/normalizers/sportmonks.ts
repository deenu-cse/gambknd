import type { SmBall, SmBatting, SmCareer, SmFixture, SmPlayer, SmPlayerDetail, SmScore } from '../live/sportmonks.schemas.js';
import type {
  BallEvent,
  BatterLine,
  BattingStats,
  BowlerLine,
  BowlingStats,
  DismissalKind,
  Extras,
  FallOfWicket,
  Innings,
  MatchFormat,
  MatchResult,
  MatchStatus,
  PlayerProfile,
  ProviderMatch,
  ScoreTick,
  Squad,
  SquadPlayer,
  StatFormat,
  TeamRef,
  Toss,
} from '../types.js';
import { finalizeInnings } from './innings.js';
import { buildTeamRef } from './match.js';
import { bowlingTypeOf, normalizeBattingStyle } from './player.js';
import { parseResultText } from './status.js';
import { cleanImage, cleanText, oversToBalls, STANDARD_OVERS } from './text.js';

/**
 * Sportmonks Cricket v2 → internal models. Ids are prefixed ("sm:123") so they can never collide
 * with CricAPI ids and so the backend can route a stored match or player back to this provider.
 */
export const SM_PREFIX = 'sm:';
export const smMatchId = (id: number): string => `${SM_PREFIX}${id}`;
export const smPlayerId = (id: number): string => `${SM_PREFIX}${id}`;
export const smSeriesId = (seasonId: number): string => `${SM_PREFIX}season:${seasonId}`;
export const isSmId = (id: string): boolean => id.startsWith(SM_PREFIX);

/** "sm:123" → 123; null for anything that isn't a Sportmonks id. */
export function parseSmId(id: string): number | null {
  if (!isSmId(id)) return null;
  const n = Number(id.slice(SM_PREFIX.length));
  return Number.isInteger(n) && n > 0 ? n : null;
}

// ── Score types (GET /scores). Wicket kinds by id; anything else that is `out` is OTHER. ──
const KIND_BY_SCORE_ID: Record<number, DismissalKind> = {
  54: 'CAUGHT', 55: 'CAUGHT',
  21: 'STUMPED', 56: 'STUMPED', 57: 'STUMPED',
  58: 'BOWLED', 79: 'BOWLED',
  83: 'LBW',
  20: 'HIT_WICKET', 87: 'HIT_WICKET',
  3: 'RUN_OUT', 5: 'RUN_OUT', 22: 'RUN_OUT', 23: 'RUN_OUT', 24: 'RUN_OUT', 25: 'RUN_OUT', 28: 'RUN_OUT', 29: 'RUN_OUT',
  32: 'RUN_OUT', 36: 'RUN_OUT', 42: 'RUN_OUT', 63: 'RUN_OUT', 64: 'RUN_OUT', 65: 'RUN_OUT', 66: 'RUN_OUT', 67: 'RUN_OUT', 68: 'RUN_OUT',
};
/** Batting rows whose wicket_id means "still in" (not out, retired hurt, absent). */
const NOT_OUT_SCORE_IDS = new Set([84, 85, 80, 81, 2, 26, 39, 45, 59, 60, 61, 62, 92]);

export function dismissalKindOfScore(score: Pick<SmScore, 'id' | 'name'>): DismissalKind {
  const known = KIND_BY_SCORE_ID[score.id];
  if (known) return known;
  const n = score.name.toLowerCase();
  if (/run ?out/.test(n)) return 'RUN_OUT';
  if (/stump/.test(n)) return 'STUMPED';
  if (/catch|caught/.test(n)) return 'CAUGHT';
  if (/lbw/.test(n)) return 'LBW';
  if (/hit wicket/.test(n)) return 'HIT_WICKET';
  if (/bowled/.test(n)) return 'BOWLED';
  return 'OTHER';
}

export function formatOf(type: string): MatchFormat {
  const t = type.trim().toLowerCase();
  if (t === 't10') return 'T10';
  if (t === 'test' || t === '4day' || t === 'test/5day') return 'TEST';
  if (t === 'odi' || t === 'list a' || t === 'odi/list a') return 'ODI';
  return 'T20';
}

/** Sportmonks status → ours. Unknown in-play labels count as LIVE. */
export function statusOf(fx: Pick<SmFixture, 'status' | 'toss_won_team_id'>): MatchStatus {
  const s = fx.status.trim().toLowerCase();
  if (s === 'ns' || s === 'postp.') return fx.toss_won_team_id ? 'TOSS' : 'UPCOMING';
  if (s === 'finished') return 'COMPLETED';
  if (s === 'aban.' || s === 'cancl.') return 'ABANDONED';
  if (s === 'innings break') return 'INNINGS_BREAK';
  if (/^int\.?$|delayed|stump|lunch|tea|dinner|rain/.test(s)) return 'RAIN_DELAY';
  return 'LIVE';
}

function teamRefOf(t: SmFixture['localteam'], fallbackId: number): TeamRef {
  if (!t) return buildTeamRef(`Team ${fallbackId}`);
  return buildTeamRef(t.name, cleanText(t.code), t.image_path);
}

function teamsOf(fx: SmFixture): { refs: [TeamRef, TeamRef]; byId: Map<number, TeamRef> } {
  const home = teamRefOf(fx.localteam, fx.localteam_id);
  const away = teamRefOf(fx.visitorteam, fx.visitorteam_id);
  return { refs: [home, away], byId: new Map([[fx.localteam_id, home], [fx.visitorteam_id, away]]) };
}

/** Everyone we can name: lineups, ball objects, man of the match. */
function nameMap(fx: SmFixture): Map<number, string> {
  const names = new Map<number, string>();
  const add = (p: SmPlayer | null | undefined) => {
    if (p) names.set(p.id, playerName(p));
  };
  fx.lineup.forEach(add);
  for (const b of fx.balls) {
    add(b.batsman);
    add(b.bowler);
  }
  add(fx.manofmatch);
  return names;
}

export function playerName(p: Pick<SmPlayer, 'id' | 'fullname' | 'firstname' | 'lastname'>): string {
  return cleanText(p.fullname) ?? ([p.firstname, p.lastname].filter(Boolean).join(' ').trim() || `Player ${p.id}`);
}

/** Run outs name the thrower and the keeper or bowler at the stumps, scorecard style: "A/B". */
function runOutFielders(throwerId: number | null, stumpsId: number | null, name: (id: number | null) => string): string | null {
  const ids = [throwerId, stumpsId].filter((v, i, a): v is number => v !== null && a.indexOf(v) === i);
  return ids.length > 0 ? ids.map(name).join('/') : null;
}

const inningsOfBoard = (scoreboard: string): number => Number(/^S(\d+)$/i.exec(scoreboard)?.[1] ?? 0);

function dismissalOf(row: SmBatting, kind: DismissalKind, name: (id: number | null) => string): string {
  const bowler = name(row.bowling_player_id);
  const fielder = name(row.catch_stump_player_id);
  switch (kind) {
    case 'CAUGHT':
      return row.catch_stump_player_id !== null && row.catch_stump_player_id === row.bowling_player_id ? `c & b ${bowler}` : `c ${fielder} b ${bowler}`;
    case 'BOWLED':
      return `b ${bowler}`;
    case 'LBW':
      return `lbw b ${bowler}`;
    case 'STUMPED':
      return `st ${fielder} b ${bowler}`;
    case 'RUN_OUT':
      return `run out (${runOutFielders(row.runout_by_id, row.catch_stump_player_id, name) ?? 'sub'})`;
    case 'HIT_WICKET':
      return `hit wicket b ${bowler}`;
    default:
      return 'out';
  }
}

function battingLines(rows: SmBatting[], name: (id: number | null) => string): { batting: BatterLine[]; fow: FallOfWicket[] } {
  const sorted = [...rows].sort((a, b) => a.sort - b.sort);
  const batting: BatterLine[] = [];
  const outs: Array<{ runs: number; balls: number; playerId: string; playerName: string }> = [];
  for (const r of sorted) {
    const isOut = r.wicket_id !== null && !NOT_OUT_SCORE_IDS.has(r.wicket_id);
    const kind = isOut && r.wicket_id !== null ? dismissalKindOfScore({ id: r.wicket_id, name: '' }) : 'OTHER';
    const pid = smPlayerId(r.player_id);
    batting.push({
      playerId: pid,
      name: name(r.player_id),
      runs: Math.trunc(r.score),
      balls: Math.trunc(r.ball),
      fours: Math.trunc(r.four_x),
      sixes: Math.trunc(r.six_x),
      dismissal: isOut ? dismissalOf(r, kind, name) : null,
      isOut,
    });
    if (isOut) outs.push({ runs: Math.trunc(r.fow_score), balls: oversToBalls(r.fow_balls), playerId: pid, playerName: name(r.player_id) });
  }
  outs.sort((a, b) => a.balls - b.balls || a.runs - b.runs);
  return { batting, fow: outs.map((o, i) => ({ wicket: i + 1, ...o })) };
}

function bowlingLines(fx: SmFixture, board: string, name: (id: number | null) => string): BowlerLine[] {
  return fx.bowling
    .filter((b) => b.scoreboard === board)
    .sort((a, b) => a.sort - b.sort)
    .map((b) => ({
      playerId: smPlayerId(b.player_id),
      name: name(b.player_id),
      balls: oversToBalls(b.overs),
      maidens: Math.trunc(b.medians),
      runs: Math.trunc(b.runs),
      wickets: Math.trunc(b.wickets),
      wides: Math.trunc(b.wide),
      noBalls: Math.trunc(b.noball),
    }));
}

function extrasOf(fx: SmFixture, board: string): Extras | null {
  const e = fx.scoreboards.find((s) => s.scoreboard === board && s.type === 'extra');
  if (!e) return null;
  const x = { wides: e.wide, noBalls: e.noball_runs, byes: e.bye, legByes: e.leg_bye, penalty: e.penalty };
  return { ...x, total: x.wides + x.noBalls + x.byes + x.legByes + x.penalty };
}

function inningsOf(fx: SmFixture, format: MatchFormat, byId: Map<number, TeamRef>, ended: boolean): Innings[] {
  const names = nameMap(fx);
  const name = (id: number | null) => (id === null ? 'sub' : (names.get(id) ?? 'sub'));
  const maxInnings = format === 'TEST' ? 4 : 2; // limited-overs S3/S4 are super overs, not match innings
  const keys = [...byId.values()].map((t) => t.key);
  const allotted = format === 'TEST' ? null : (STANDARD_OVERS[format] ?? 20) * 6;

  const out: Innings[] = [...fx.runs]
    .filter((r) => r.inning >= 1 && r.inning <= maxInnings)
    .sort((a, b) => a.inning - b.inning)
    .map((r) => {
      const board = `S${r.inning}`;
      const batKey = byId.get(r.team_id)?.key ?? keys[0] ?? 'unknown';
      const { batting, fow } = battingLines(
        fx.batting.filter((b) => b.scoreboard === board),
        name,
      );
      return {
        number: r.inning,
        battingTeamKey: batKey,
        bowlingTeamKey: keys.find((k) => k !== batKey) ?? 'unknown',
        battingTeamInferred: false,
        runs: Math.trunc(r.score),
        wickets: Math.min(10, Math.trunc(r.wickets)),
        balls: oversToBalls(r.overs),
        isComplete: false,
        target: null,
        allottedBalls: allotted,
        extras: extrasOf(fx, board),
        batting,
        bowling: bowlingLines(fx, board, name),
        fallOfWickets: fow,
      };
    });
  const done = finalizeInnings(out, format, ended);

  // Rain-reduced chase: Sportmonks publishes the revised target and overs.
  const second = done[1];
  const rpcTarget = Number(fx.rpc_target ?? 0);
  const rpcOvers = Number(fx.rpc_overs ?? 0);
  if (second && format !== 'TEST' && rpcTarget > 0) {
    second.target = rpcTarget;
    if (rpcOvers > 0) second.allottedBalls = oversToBalls(rpcOvers);
    second.isComplete = ended || second.runs >= rpcTarget || second.wickets >= 10 || (second.allottedBalls !== null && second.balls >= second.allottedBalls);
  }
  return done;
}

function tossOf(fx: SmFixture, byId: Map<number, TeamRef>): Toss | null {
  const team = fx.toss_won_team_id ? byId.get(fx.toss_won_team_id) : undefined;
  if (!team || !fx.elected) return null;
  return { winnerKey: team.key, decision: /bat/i.test(fx.elected) ? 'BAT' : 'BOWL' };
}

function resultOf(fx: SmFixture, status: MatchStatus, refs: [TeamRef, TeamRef], byId: Map<number, TeamRef>): MatchResult | null {
  const note = cleanText(fx.note)?.replace(/[`´]+$/g, '').trim() ?? '';
  if (status === 'ABANDONED') {
    return { type: /no result/i.test(note) && fx.runs.length > 0 ? 'NO_RESULT' : 'ABANDONED', winnerKey: null, margin: null, method: null, superOver: false, confident: true };
  }
  if (status !== 'COMPLETED') return null;
  const dnr = (fx.draw_noresult ?? '').toLowerCase();
  if (/no ?result/.test(dnr) || /no result/i.test(note)) return { type: 'NO_RESULT', winnerKey: null, margin: null, method: null, superOver: false, confident: true };
  if (/draw/.test(dnr)) return { type: 'DRAW', winnerKey: null, margin: null, method: null, superOver: false, confident: true };

  const parsed = parseResultText(note, refs);
  const winner = fx.winner_team_id ? byId.get(fx.winner_team_id) : undefined;
  if (winner) {
    return {
      type: 'WIN',
      winnerKey: winner.key,
      margin: parsed?.type === 'WIN' ? parsed.margin : null,
      method: parsed?.method ?? (/\b(DLS|D\/L)\b/i.test(note) ? 'DLS' : null),
      superOver: Boolean(fx.super_over) || /super over/i.test(note),
      confident: true,
    };
  }
  if (parsed) return parsed;
  if (/tied/i.test(note)) return { type: 'TIE', winnerKey: null, margin: null, method: null, superOver: false, confident: true };
  // Finished, but no winner and no readable note yet: leave it for the next poll or manual settlement.
  return { type: 'WIN', winnerKey: null, margin: null, method: null, superOver: false, confident: false };
}

function statusTextOf(fx: SmFixture, status: MatchStatus, byId: Map<number, TeamRef>): string {
  const note = cleanText(fx.note)?.replace(/[`´]+$/g, '').trim();
  if (note) return note;
  const toss = fx.toss_won_team_id ? byId.get(fx.toss_won_team_id) : undefined;
  if (toss && fx.elected && (status === 'TOSS' || status === 'LIVE')) return `${toss.name} won the toss and elected to ${/bat/i.test(fx.elected) ? 'bat' : 'bowl'}`;
  if (status === 'UPCOMING') return 'Match not started';
  return fx.status;
}

function seriesNameOf(fx: SmFixture): string | null {
  const league = cleanText(fx.league?.name);
  if (!league) return null;
  const season = cleanText(fx.season?.name);
  return season ? `${league} ${season}` : league;
}

/** One fixture (any include set) → ProviderMatch. */
export function normalizeFixture(fx: SmFixture): ProviderMatch {
  const { refs, byId } = teamsOf(fx);
  const format = formatOf(fx.type);
  const status = statusOf(fx);
  const ended = status === 'COMPLETED' || status === 'ABANDONED' || status === 'NO_RESULT';
  const innings = inningsOf(fx, format, byId, ended);
  const result = resultOf(fx, status, refs, byId);
  const finalStatus: MatchStatus = result?.type === 'NO_RESULT' && status === 'COMPLETED' ? 'NO_RESULT' : status;
  const seriesName = seriesNameOf(fx);
  const round = cleanText(fx.round);
  const start = new Date(fx.starting_at);
  return {
    providerId: smMatchId(fx.id),
    source: 'live',
    title: [`${refs[0].name} vs ${refs[1].name}`, round, seriesName].filter(Boolean).join(', '),
    matchLabel: round,
    seriesProviderId: fx.season_id ? smSeriesId(fx.season_id) : null,
    seriesName,
    format,
    scheduledOvers: STANDARD_OVERS[format],
    teams: refs,
    venue: fx.venue ? { name: fx.venue.name, city: cleanText(fx.venue.city) } : null,
    startTime: Number.isNaN(start.getTime()) ? new Date(0) : start,
    startTimeConfirmed: !Number.isNaN(start.getTime()),
    status: finalStatus,
    statusText: statusTextOf(fx, finalStatus, byId),
    toss: tossOf(fx, byId),
    innings,
    result,
    capabilities: { ballByBall: true, scorecard: true, toss: true, squads: true, playerStats: true, lineups: true },
  };
}

// ── Ball by ball ──

interface BallParts {
  runsBat: number;
  extras: BallEvent['extras'];
  isLegal: boolean;
  isDelivery: boolean;
}

/**
 * Splits one Sportmonks score type into bat runs and extras. Quirks handled (see GET /scores):
 * no-balls are flagged `ball: true`, wides carry their runs in `runs`, and byes/leg-byes are
 * counted in their own fields with `runs` meaning something else.
 */
export function splitScore(s: SmScore): BallParts {
  const name = s.name.toLowerCase();
  const isWide = !s.ball && /wide/.test(name);
  const penalty = Number(/(\d+)\s*pen/.exec(name)?.[1] ?? 0);
  const noBalls = s.noball > 0 ? Math.max(1, Math.trunc(s.noball_runs)) : 0;
  const byes = Math.trunc(s.bye);
  const legByes = Math.trunc(s.leg_bye);
  if (isWide) {
    return { runsBat: 0, extras: { wides: Math.trunc(s.runs) + byes + legByes, noBalls: 0, byes: 0, legByes: 0, penalty: 0 }, isLegal: false, isDelivery: true };
  }
  const runsBat = (byes > 0 || legByes > 0) && noBalls === 0 ? 0 : Math.max(0, Math.trunc(s.runs) - noBalls);
  // Penalty-only rows, "absent" and "retired out" are events, not deliveries.
  const isDelivery = s.ball !== false || s.out;
  return { runsBat, extras: { wides: 0, noBalls, byes, legByes, penalty }, isLegal: s.ball !== false && noBalls === 0, isDelivery };
}

/** Over notation "12.3" → { over: 12, ball: 3 }. An extra carries the number of the ball still to come. */
function notationOf(ball: number): { over: number; ball: number } {
  const tenths = Math.round(ball * 10);
  return { over: Math.floor(tenths / 10), ball: tenths % 10 };
}

/** An innings can still receive balls until a later innings starts or the match ends. */
function completedInnings(fx: Pick<SmFixture, 'runs' | 'status'>): (n: number) => boolean {
  const ended = /^(finished|aban\.|cancl\.)$/i.test(fx.status.trim());
  const latest = fx.runs.reduce((m, r) => Math.max(m, r.inning), 0);
  return (n) => ended || n < latest;
}

/**
 * All balls of a fixture → BallEvents, innings by innings, in over order. `seq` counts every
 * delivery (extras included) from 1 within an innings, so repeated syncs insert only new balls.
 *
 * Sportmonks sometimes enters a missed ball minutes later, with a newer id than the balls after
 * it. So balls are ordered by their over notation, legal-ball counts come from that notation,
 * and while an innings is in progress nothing past a missing ball is released: the stored
 * stream is always a gap-free prefix, which keeps seq stable and the per-ball score (used to
 * settle session markets) exact. A finished innings releases everything it has.
 */
export function normalizeBalls(fx: Pick<SmFixture, 'balls' | 'lineup' | 'type' | 'manofmatch' | 'runs' | 'status'>): BallEvent[] {
  const isComplete = completedInnings(fx);
  const names = nameMap(fx as SmFixture);
  const name = (id: number | null | undefined) => (id ? (names.get(id) ?? `Player ${id}`) : 'sub');
  const maxInnings = formatOf(fx.type) === 'TEST' ? 4 : 2;
  const byInnings = new Map<number, SmBall[]>();
  for (const b of fx.balls) {
    const inn = inningsOfBoard(b.scoreboard);
    if (inn < 1 || inn > maxInnings) continue;
    const list = byInnings.get(inn) ?? [];
    list.push(b);
    byInnings.set(inn, list);
  }

  const out: BallEvent[] = [];
  for (const [innings, list] of [...byInnings.entries()].sort((a, b) => a[0] - b[0])) {
    // An extra carries the number of the legal ball that follows it, so within one number the
    // extras come first, even one typed in after that legal ball.
    const legal = (b: SmBall) => (splitScore(b.score).isLegal ? 1 : 0);
    list.sort((a, b) => Math.round(a.ball * 10) - Math.round(b.ball * 10) || legal(a) - legal(b) || a.id - b.id);
    const settled = isComplete(innings);
    let seq = 0;
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    // Penalty runs typed in as a row of their own go onto the next delivery, so the running score has them.
    let penalty = 0;
    for (const b of list) {
      const parts = splitScore(b.score);
      if (!parts.isDelivery) {
        penalty += parts.extras.penalty;
        continue;
      }
      const n = notationOf(b.ball);
      const ballInOver = Math.max(0, parts.isLegal ? n.ball : n.ball - 1);
      const legalAfter = n.over * 6 + ballInOver;
      // A legal ball before this one hasn't arrived yet: hold the rest back until it does.
      if (!settled && legalAfter > legalBalls + (parts.isLegal ? 1 : 0)) break;
      legalBalls = Math.max(legalBalls, legalAfter);
      const over = n.over;
      const e = penalty > 0 ? { ...parts.extras, penalty: parts.extras.penalty + penalty } : parts.extras;
      penalty = 0;
      const totalRuns = parts.runsBat + e.wides + e.noBalls + e.byes + e.legByes + e.penalty;
      runs += totalRuns;
      const isOut = b.score.is_wicket && b.score.out;
      if (isOut) wickets += 1;
      const batterId = b.batsman_id ?? b.batsman_one_on_creeze_id ?? 0;
      const nonStriker = b.batsman_one_on_creeze_id === batterId ? b.batsman_two_on_creeze_id : b.batsman_one_on_creeze_id;
      const kind = isOut ? dismissalKindOfScore(b.score) : null;
      const fielderName =
        kind === 'RUN_OUT' ? runOutFielders(b.runout_by_id, b.catchstump_id, name) : (kind === 'CAUGHT' || kind === 'STUMPED') && b.catchstump_id ? name(b.catchstump_id) : null;
      const outId = b.batsmanout_id ?? batterId;
      seq += 1;
      const ev: BallEvent = {
        innings,
        over,
        ballInOver,
        seq,
        batterId: smPlayerId(batterId),
        batterName: b.batsman ? playerName(b.batsman) : name(batterId),
        nonStrikerId: nonStriker ? smPlayerId(nonStriker) : 'unknown',
        bowlerId: b.bowler_id ? smPlayerId(b.bowler_id) : 'unknown',
        bowlerName: b.bowler ? playerName(b.bowler) : name(b.bowler_id),
        runsBat: parts.runsBat,
        extras: e,
        totalRuns,
        isLegal: parts.isLegal,
        isBoundary: (b.score.four && parts.runsBat === 4) || (b.score.six && parts.runsBat === 6),
        wicket: kind ? { kind, playerOutId: smPlayerId(outId), playerOutName: name(outId), fielderName } : null,
        commentary: '',
        scoreAfter: { runs, wickets: Math.min(10, wickets), balls: legalBalls },
        occurredAt: b.updated_at ? new Date(b.updated_at) : new Date(),
      };
      ev.commentary = describeBall(ev);
      out.push(ev);
    }
  }
  return out;
}

const WICKET_TEXT: Record<DismissalKind, string> = {
  CAUGHT: 'caught',
  BOWLED: 'bowled',
  LBW: 'lbw',
  RUN_OUT: 'run out',
  STUMPED: 'stumped',
  HIT_WICKET: 'hit wicket',
  OTHER: 'out',
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The feed has no text commentary, so describe the ball from its facts only: who bowled to whom,
 * what was scored, and how a wicket fell. Nothing is invented about shots or fielding positions.
 */
export function describeBall(b: BallEvent): string {
  const lead = `${b.bowlerName} to ${b.batterName}`;
  const parts: string[] = [];
  if (b.extras.wides > 0) parts.push(b.extras.wides === 1 ? 'wide' : `${b.extras.wides} wides`);
  if (b.extras.noBalls > 0) parts.push(b.extras.noBalls === 1 ? 'no-ball' : `${b.extras.noBalls} no-balls`);
  if (b.runsBat === 6 && b.isBoundary) parts.push('SIX!');
  else if (b.runsBat === 4 && b.isBoundary) parts.push('FOUR!');
  else if (b.runsBat > 0) parts.push(plural(b.runsBat, 'run'));
  if (b.extras.byes > 0) parts.push(plural(b.extras.byes, 'bye'));
  if (b.extras.legByes > 0) parts.push(plural(b.extras.legByes, 'leg bye'));
  if (b.extras.penalty > 0) parts.push(`${b.extras.penalty} penalty runs`);
  if (b.wicket) {
    const w = b.wicket;
    const by = w.fielderName && (w.kind === 'CAUGHT' || w.kind === 'STUMPED' || w.kind === 'RUN_OUT') ? ` by ${w.fielderName}` : '';
    parts.push(`OUT! ${w.playerOutName} ${WICKET_TEXT[w.kind]}${by}`);
  }
  if (parts.length === 0) parts.push('no run');
  const text = `${lead}, ${parts.join(', ')}`;
  return text.endsWith('!') ? text : `${text}.`;
}

/** Change detector for one live fixture: anything a viewer could see moves the fingerprint. */
export function tickOf(fx: SmFixture): ScoreTick {
  const status = statusOf(fx);
  const last = fx.balls.reduce<SmBall | null>((m, b) => (!m || b.id > m.id ? b : m), null);
  return {
    providerId: smMatchId(fx.id),
    phase: status === 'UPCOMING' || status === 'TOSS' ? 'fixture' : status === 'COMPLETED' || status === 'ABANDONED' || status === 'NO_RESULT' ? 'result' : 'live',
    fingerprint: [
      fx.status,
      fx.note ?? '',
      fx.toss_won_team_id ?? '',
      fx.winner_team_id ?? '',
      fx.runs.map((r) => `${r.inning}:${r.score}/${r.wickets}@${r.overs}`).join(','),
      fx.balls.length,
      last ? `${last.id}:${last.score.id}` : '',
      // Details typed in after the ball (the catcher, who was run out, a corrected score) change no count.
      fx.balls.reduce((s, b) => s + b.score.id + (b.batsman_id ?? 0) + (b.bowler_id ?? 0) + (b.batsmanout_id ?? 0) + (b.catchstump_id ?? 0) + (b.runout_by_id ?? 0), 0),
      // The XIs are named around the toss, often with nothing else changing.
      `${fx.lineup.length}:${fx.lineup.reduce((s, p) => s + p.id, 0)}`,
    ].join('|'),
  };
}

// ── Squads and players ──

/** Allrounders who bat in the top six count as batting allrounders. */
const TOP_ORDER_SLOTS = 6;

/**
 * Sportmonks positions are coarse: "Allrounder" covers batting and bowling allrounders alike, and
 * "Wicketkeeper" is also given to batters who keep for other sides. In a fixture lineup only the
 * `wicketkeeper` flag marks today's keeper. `slot` is where the player bats (or is expected to);
 * without one an allrounder counts as a batting allrounder, like CricAPI's plain "Allrounder".
 */
export function roleOf(p: SmPlayer, slot?: number): SquadPlayer['role'] {
  const pos = (p.position?.name ?? '').toLowerCase();
  if (p.lineup?.wicketkeeper) return 'WK_BATTER';
  if (/keeper/.test(pos)) return p.lineup ? 'BATTER' : 'WK_BATTER';
  if (/allround/.test(pos)) return slot !== undefined && slot > TOP_ORDER_SLOTS ? 'BOWL_ALLROUNDER' : 'BAT_ALLROUNDER';
  if (/bowl/.test(pos)) return 'BOWLER';
  if (/bat/.test(pos)) return 'BATTER';
  return 'UNKNOWN';
}

/**
 * Batting slot of each lineup player: their place on the card once they have batted. Before that,
 * their place in the lineup (roughly the batting order), but never above the batters their side has
 * already used. Late changes are appended after the substitutes, so a place listed after a
 * substitute says nothing. Substitutes who haven't batted get no slot.
 */
function battingSlots(fx: SmFixture): Map<number, number> {
  const maxInnings = formatOf(fx.type) === 'TEST' ? 4 : 2; // limited-overs S3/S4 are super overs
  const firstBoard = new Map<number, number>();
  for (const b of fx.batting) {
    const n = inningsOfBoard(b.scoreboard);
    if (n >= 1 && n <= maxInnings) firstBoard.set(b.team_id, Math.min(firstBoard.get(b.team_id) ?? n, n));
  }
  const carded = new Map<number, number>();
  const used = new Map<number, number>();
  for (const b of fx.batting) {
    if (inningsOfBoard(b.scoreboard) !== firstBoard.get(b.team_id) || carded.has(b.player_id)) continue;
    carded.set(b.player_id, b.sort);
    used.set(b.team_id, (used.get(b.team_id) ?? 0) + 1);
  }
  const slots = new Map<number, number>();
  const listed = new Map<number, number>();
  const pastSubs = new Set<number>();
  for (const p of fx.lineup) {
    const team = p.lineup?.team_id;
    if (team === undefined) continue;
    const isSub = p.lineup?.substitution === true;
    if (isSub) pastSubs.add(team);
    else listed.set(team, (listed.get(team) ?? 0) + 1);
    const card = carded.get(p.id);
    if (card !== undefined) slots.set(p.id, card);
    if (card !== undefined || isSub) continue;
    const floor = (used.get(team) ?? 0) + 1;
    const place = pastSubs.has(team) ? 0 : (listed.get(team) ?? 0);
    if (place > 0 || floor > 1) slots.set(p.id, Math.max(place, floor));
  }
  return slots;
}

function prettyStyle(style: string | null): string | null {
  const s = cleanText(style);
  return s ? s.replace(/-/g, ' ') : null;
}

export function squadPlayerOf(p: SmPlayer, slot?: number): SquadPlayer {
  return {
    playerId: smPlayerId(p.id),
    name: playerName(p),
    role: roleOf(p, slot),
    battingStyle: normalizeBattingStyle(p.battingstyle ?? undefined),
    bowlingStyle: prettyStyle(p.bowlingstyle),
    bowlingType: bowlingTypeOf(p.bowlingstyle ?? undefined),
    country: cleanText(p.country?.name),
    imageUrl: cleanImage(p.image_path),
  };
}

/** Fixture lineups (playing XI + subs) → one squad per side. Include `batting` to place allrounders by the card. */
export function squadsFromLineup(fx: SmFixture): Squad[] {
  const { byId } = teamsOf(fx);
  const slots = battingSlots(fx);
  const out: Squad[] = [];
  for (const [teamId, team] of byId) {
    const players = fx.lineup.filter((p) => p.lineup?.team_id === teamId).map((p) => squadPlayerOf(p, slots.get(p.id)));
    if (players.length > 0) out.push({ team, players, lineup: true });
  }
  return out;
}

const STAT_FORMAT: Record<string, StatFormat> = { t20: 'T20', t20i: 'T20', odi: 'ODI', 'list a': 'ODI', test: 'TEST', '4day': 'TEST', 'test/5day': 'TEST' };
const x100 = (n: number) => Math.round(n * 100);

function sumBatting(rows: NonNullable<SmCareer['batting']>[]): BattingStats {
  const s = rows.reduce(
    (a, r) => ({
      matches: a.matches + r.matches,
      innings: a.innings + r.innings,
      runs: a.runs + r.runs_scored,
      balls: a.balls + r.balls_faced,
      notOuts: a.notOuts + r.not_outs,
      high: Math.max(a.high, r.highest_inning_score),
      fours: a.fours + r.four_x,
      sixes: a.sixes + r.six_x,
      fifties: a.fifties + r.fifties,
      hundreds: a.hundreds + r.hundreds,
    }),
    { matches: 0, innings: 0, runs: 0, balls: 0, notOuts: 0, high: 0, fours: 0, sixes: 0, fifties: 0, hundreds: 0 },
  );
  const outs = s.innings - s.notOuts;
  return {
    matches: s.matches, innings: s.innings, runs: s.runs, ballsFaced: s.balls, highScore: s.high, highScoreNotOut: false,
    average100: outs > 0 ? x100(s.runs / outs) : 0,
    strikeRate100: s.balls > 0 ? x100((s.runs * 100) / s.balls) : 0,
    notOuts: s.notOuts, fours: s.fours, sixes: s.sixes, fifties: s.fifties, hundreds: s.hundreds, doubleHundreds: 0,
  };
}

function sumBowling(rows: NonNullable<SmCareer['bowling']>[]): BowlingStats {
  const s = rows.reduce(
    (a, r) => ({
      matches: a.matches + r.matches,
      innings: a.innings + r.innings,
      balls: a.balls + oversToBalls(r.overs),
      runs: a.runs + r.runs,
      wickets: a.wickets + r.wickets,
      five: a.five + r.five_wickets,
      ten: a.ten + r.ten_wickets,
    }),
    { matches: 0, innings: 0, balls: 0, runs: 0, wickets: 0, five: 0, ten: 0 },
  );
  return {
    matches: s.matches, innings: s.innings, balls: s.balls, runs: s.runs, wickets: s.wickets,
    average100: s.wickets > 0 ? x100(s.runs / s.wickets) : 0,
    economy100: s.balls > 0 ? x100((s.runs * 6) / s.balls) : 0,
    strikeRate100: s.wickets > 0 ? x100(s.balls / s.wickets) : 0,
    bestInnings: null, bestMatch: null, fiveWickets: s.five, tenWickets: s.ten,
  };
}

/** Player with `career` (one row per season and format) → profile with career totals per format. */
export function normalizePlayerDetail(p: SmPlayerDetail): PlayerProfile {
  const batting: Partial<Record<StatFormat, NonNullable<SmCareer['batting']>[]>> = {};
  const bowling: Partial<Record<StatFormat, NonNullable<SmCareer['bowling']>[]>> = {};
  for (const c of p.career) {
    const f = STAT_FORMAT[(c.type ?? '').trim().toLowerCase()];
    if (!f) continue;
    if (c.batting) (batting[f] ??= []).push(c.batting);
    if (c.bowling) (bowling[f] ??= []).push(c.bowling);
  }
  const dob = p.dateofbirth ? new Date(`${p.dateofbirth}T00:00:00Z`) : null;
  return {
    ...squadPlayerOf(p),
    placeOfBirth: null,
    dateOfBirth: dob && !Number.isNaN(dob.getTime()) ? dob : null,
    stats: {
      batting: Object.fromEntries(Object.entries(batting).map(([f, rows]) => [f, sumBatting(rows)])),
      bowling: Object.fromEntries(Object.entries(bowling).map(([f, rows]) => [f, sumBowling(rows)])),
    },
  };
}
