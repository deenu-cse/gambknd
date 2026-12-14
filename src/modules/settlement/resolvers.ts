import { FINISHED_STATUSES, type BallEvent, type Innings } from '../../providers/cricket/types.js';
import { isHighSide } from '../markets/fancy.js';
import type { MarketResult } from '../markets/market.model.js';
import type { IMarket } from '../markets/market.model.js';
import type { IMatch } from '../matches/match.model.js';

/**
 * Pure resolvers: (market, match, balls) → result, or null when the market can't be decided yet
 * (or needs a human). Every rule here is written down in docs/MARKET_RULES.md.
 */
export type Resolution = MarketResult;

type MatchFacts = Pick<IMatch, 'status' | 'result' | 'toss' | 'innings' | 'scheduledOvers' | 'teams' | 'format' | 'penaltyMarks'>;
type MarketFacts = Pick<IMarket, 'type' | 'params' | 'lineX10' | 'selections'>;

const finished = (m: MatchFacts): boolean => FINISHED_STATUSES.includes(m.status);
const abandoned = (m: MatchFacts): boolean => m.status === 'ABANDONED' || m.status === 'NO_RESULT';

function win(ids: string[], settledValue: number | null = null, voidSelectionIds: string[] = []): Resolution {
  return { winningSelectionIds: ids, deadHeatWays: Math.max(1, ids.length), isVoid: false, reason: null, settledValue, voidSelectionIds };
}

export function voidResult(reason: string): Resolution {
  return { winningSelectionIds: [], deadHeatWays: 1, isVoid: true, reason, settledValue: null, voidSelectionIds: [] };
}

function overUnder(value: number, lineX10: number | null, ids: [string, string] = ['over', 'under']): Resolution | null {
  if (lineX10 === null) return null;
  return win([value * 10 > lineX10 ? ids[0] : ids[1]], value);
}

/**
 * A fancy market whose number was cut short (rain, an abandoned match, a batter who never got out):
 * what was reached is only a floor. Bets it already decides settle — Yes below it won, No below it
 * lost — and the rest are void (settlement reads `atLeast`).
 */
function floorResult(market: MarketFacts, value: number, reason: string): Resolution {
  const hi = market.selections.find((s) => isHighSide(s.id))?.id;
  const passed = hi !== undefined && market.lineX10 !== null && value * 10 > market.lineX10;
  return { ...win(passed ? [hi] : [], value), reason, atLeast: true };
}

/** Did the innings end on its own (all out, overs used, chase won), rather than being cut short? */
export function completedNaturally(inn: Innings, m: MatchFacts): boolean {
  const allotted = inn.allottedBalls ?? (m.scheduledOvers ? m.scheduledOvers * 6 : null);
  return inn.wickets >= 10 || (allotted !== null && inn.balls >= allotted) || (inn.target !== null && inn.runs >= inn.target);
}

function inningsOf(m: MatchFacts, n: number): Innings | null {
  return m.innings.find((i) => i.number === n) ?? null;
}

const BUCKET: Record<string, string> = { CAUGHT: 'CAUGHT', BOWLED: 'BOWLED', LBW: 'LBW', RUN_OUT: 'RUN_OUT', STUMPED: 'OTHER', HIT_WICKET: 'OTHER', OTHER: 'OTHER' };

function resolveMatchWinner(market: MarketFacts, m: MatchFacts): Resolution | null {
  if (!finished(m)) return null;
  const r = m.result;
  if (!r) return null;
  if (r.type === 'ABANDONED' || r.type === 'NO_RESULT') return voidResult(`match ${r.type.toLowerCase().replace('_', ' ')}`);
  if (r.type === 'TIE') return voidResult('tie without a super over');
  if (r.type === 'DRAW') return market.selections.some((s) => s.id === 'draw') ? win(['draw']) : voidResult('match drawn');
  // A recognised result line whose winner we couldn't map stays for manual settlement (A-12).
  if (!r.confident || !r.winnerKey) return null;
  return win([r.winnerKey]);
}

function resolveInningsTotal(market: MarketFacts, m: MatchFacts): Resolution | null {
  const inn = inningsOf(m, market.params.innings ?? 1);
  if (inn && inn.isComplete && completedNaturally(inn, m)) return overUnder(inn.runs, market.lineX10);
  // Runs only go up: an innings cut short still decides every run line below its score.
  if (inn && (inn.isComplete || finished(m))) return floorResult(market, inn.runs, 'innings cut short');
  return finished(m) ? voidResult('innings not completed') : null;
}

/**
 * Penalty runs the feed has only on the scorecard, with no delivery to place them on, split into
 * those that surely fell within legal balls start+1..end of the innings and those that may have.
 * A penalty between two deliveries counts with the one before it. Sync notes the window each
 * appeared in; runs without a matching note could have come any time so far.
 */
function unplacedWithin(m: MatchFacts, inn: Innings | null, own: readonly BallEvent[], start: number, end: number): { sure: number; maybe: number } {
  const unplaced = Math.max(0, (inn?.extras?.penalty ?? 0) - own.reduce((s, b) => s + b.extras.penalty, 0));
  if (!inn || unplaced === 0) return { sure: 0, maybe: 0 };
  const noted = (m.penaltyMarks ?? []).filter((x) => x.innings === inn.number);
  const marks = noted.reduce((s, x) => s + x.runs, 0) === unplaced ? noted : [{ from: 0, to: inn.balls, runs: unplaced }];
  let sure = 0;
  let maybe = 0;
  for (const x of marks) {
    if ((start === 0 || x.from > start) && x.to <= end) sure += x.runs;
    else if (!((start > 0 && x.to <= start) || x.from > end)) maybe += x.runs;
  }
  return { sure, maybe };
}

/**
 * Over/under on runs off the deliveries plus penalty runs only the scorecard has. Settles when
 * the ones that may fall inside can't change the result; otherwise waits, and voids at the end.
 */
function withPenalty(runs: number, p: { sure: number; maybe: number }, lineX10: number | null, ids: [string, string], ended: boolean, span: string): Resolution | null {
  const result = overUnder(runs + p.sure, lineX10, ids);
  if (p.maybe === 0 || !result) return result;
  const withMaybe = overUnder(runs + p.sure + p.maybe, lineX10, ids);
  if (withMaybe?.winningSelectionIds[0] === result.winningSelectionIds[0]) return result;
  return ended ? voidResult(`penalty runs the feed could not place may fall inside the ${span}`) : null;
}

function resolveSession(market: MarketFacts, m: MatchFacts, balls: readonly BallEvent[]): Resolution | null {
  const n = market.params.innings ?? 1;
  const end = (market.params.overs ?? 0) * 6;
  const own = balls.filter((b) => b.innings === n);
  const inn = inningsOf(m, n);
  const atEnd = own.find((b) => b.isLegal && b.scoreAfter.balls === end);
  if (atEnd) return withPenalty(atEnd.scoreAfter.runs, unplacedWithin(m, inn, own, 0, end), market.lineX10, ['yes', 'no'], finished(m) || inn?.isComplete === true, 'session');
  if (inn?.isComplete && completedNaturally(inn, m)) return overUnder(inn.runs, market.lineX10, ['yes', 'no']);
  if (inn && (inn.isComplete || finished(m))) return floorResult(market, inn.runs, 'session overs not completed');
  return finished(m) || inn?.isComplete ? voidResult('session overs not completed') : null;
}

function resolveNextOver(market: MarketFacts, m: MatchFacts, balls: readonly BallEvent[]): Resolution | null {
  const n = market.params.innings ?? 1;
  const over = market.params.over ?? 0;
  const own = balls.filter((b) => b.innings === n);
  const inOver = own.filter((b) => b.over === over);
  const runs = inOver.reduce((s, b) => s + b.totalRuns, 0);
  const inn = inningsOf(m, n);
  const ended = finished(m) || inn?.isComplete === true;
  const bowled = inOver.filter((b) => b.isLegal).length >= 6 || (inn?.isComplete && completedNaturally(inn, m) && inOver.length > 0);
  if (!bowled) return ended ? voidResult('over not completed') : null;
  return withPenalty(runs, unplacedWithin(m, inn, own, over * 6, over * 6 + 6), market.lineX10, ['over', 'under'], ended, 'over');
}

function resolveFallOfWicket(market: MarketFacts, m: MatchFacts): Resolution | null {
  const inn = inningsOf(m, market.params.innings ?? 1);
  const w = market.params.wicket ?? 1;
  const fow = inn?.fallOfWickets.find((f) => f.wicket === w);
  if (fow) return overUnder(fow.runs, market.lineX10);
  if (!inn) return finished(m) ? voidResult('innings not played') : null;
  // Wicket never fell: the innings' final total counts if it finished naturally.
  if (inn.isComplete && completedNaturally(inn, m)) return overUnder(inn.runs, market.lineX10);
  // The total at the fall can't be lower than the score reached, so that score is a floor.
  return inn.isComplete || finished(m) ? floorResult(market, inn.runs, 'innings cut short before the wicket') : null;
}

function resolveDismissal(market: MarketFacts, m: MatchFacts, balls: readonly BallEvent[]): Resolution | null {
  const n = market.params.innings ?? 1;
  const w = market.params.wicket ?? 1;
  const wicketBall = balls.filter((b) => b.innings === n && b.wicket).find((b) => b.scoreAfter.wickets === w);
  if (wicketBall?.wicket) return win([BUCKET[wicketBall.wicket.kind] ?? 'OTHER']);
  const inn = inningsOf(m, n);
  return inn?.isComplete || finished(m) ? voidResult('wicket did not fall') : null;
}

function resolvePlayerRuns(market: MarketFacts, m: MatchFacts): Resolution | null {
  const inn = inningsOf(m, market.params.innings ?? 1);
  const line = inn?.batting.find((b) => b.playerId === market.params.playerId);
  if (!inn || !line) return finished(m) ? voidResult('player did not bat') : null;
  if (line.isOut || (inn.isComplete && completedNaturally(inn, m))) return overUnder(line.runs, market.lineX10);
  return inn.isComplete || finished(m) ? floorResult(market, line.runs, 'innings cut short with the player not out') : null;
}

/** Top batsman/bowler: winners are tied leaders (dead heat). Non-participants are void selections. */
function resolveTopPlayer(market: MarketFacts, m: MatchFacts): Resolution | null {
  if (!finished(m)) return null;
  if (abandoned(m)) return voidResult('match abandoned');
  const team = market.params.teamKey;
  const batted = m.innings.filter((i) => i.battingTeamKey === team);
  const bowled = m.innings.filter((i) => i.bowlingTeamKey === team);
  const participants = new Set([...batted.flatMap((i) => i.batting.map((b) => b.playerId)), ...bowled.flatMap((i) => i.bowling.map((b) => b.playerId))]);
  const voidIds = market.selections.filter((s) => !participants.has(s.id)).map((s) => s.id);

  if (market.type === 'TOP_BATSMAN') {
    const runs = new Map<string, number>();
    for (const b of batted.flatMap((i) => i.batting)) runs.set(b.playerId, (runs.get(b.playerId) ?? 0) + b.runs);
    if (runs.size === 0) return voidResult('team did not bat');
    const best = Math.max(...runs.values());
    return win([...runs].filter(([, r]) => r === best).map(([id]) => id), best, voidIds);
  }
  const figs = new Map<string, { w: number; r: number }>();
  for (const b of bowled.flatMap((i) => i.bowling)) {
    const f = figs.get(b.playerId) ?? { w: 0, r: 0 };
    figs.set(b.playerId, { w: f.w + b.wickets, r: f.r + b.runs });
  }
  const maxW = Math.max(0, ...[...figs.values()].map((f) => f.w));
  if (maxW === 0) return voidResult('no wickets taken');
  const leaders = [...figs].filter(([, f]) => f.w === maxW);
  const minR = Math.min(...leaders.map(([, f]) => f.r));
  return win(leaders.filter(([, f]) => f.r === minR).map(([id]) => id), maxW, voidIds);
}

function openingStand(inn: Innings | null, m: MatchFacts): number | null {
  if (!inn) return null;
  const first = inn.fallOfWickets[0];
  if (first) return first.runs;
  return inn.isComplete && completedNaturally(inn, m) ? inn.runs : null;
}

function resolveOpening(_market: MarketFacts, m: MatchFacts): Resolution | null {
  const i1 = inningsOf(m, 1);
  const i2 = inningsOf(m, 2);
  const a = openingStand(i1, m);
  const b = openingStand(i2, m);
  // Decided early when the chasers' unbroken stand already beats the first one.
  if (a !== null && i2 && b === null && i2.runs > a && i2.fallOfWickets.length === 0) return win([i2.battingTeamKey], i2.runs);
  if (a === null || b === null || !i1 || !i2) return finished(m) ? voidResult('opening stands not completed') : null;
  if (a === b) return win([i1.battingTeamKey, i2.battingTeamKey], a);
  return win([a > b ? i1.battingTeamKey : i2.battingTeamKey], Math.max(a, b));
}

export function resolveMarket(market: MarketFacts, match: MatchFacts, balls: readonly BallEvent[]): Resolution | null {
  switch (market.type) {
    case 'MATCH_WINNER':
    case 'BOOKMAKER':
      return resolveMatchWinner(market, match);
    case 'TOSS_WINNER':
      if (match.toss) return win([match.toss.winnerKey]);
      return finished(match) ? voidResult('toss did not take place') : null;
    case 'INNINGS_TOTAL':
      return resolveInningsTotal(market, match);
    case 'SESSION_RUNS':
      return resolveSession(market, match, balls);
    case 'NEXT_OVER_RUNS':
      return resolveNextOver(market, match, balls);
    case 'FALL_OF_NEXT_WICKET':
      return resolveFallOfWicket(market, match);
    case 'DISMISSAL_METHOD':
      return resolveDismissal(market, match, balls);
    case 'PLAYER_RUNS':
      return resolvePlayerRuns(market, match);
    case 'TOP_BATSMAN':
    case 'TOP_BOWLER':
      return resolveTopPlayer(market, match);
    case 'OPENING_PARTNERSHIP':
      return resolveOpening(market, match);
    case 'CUSTOM':
      return null; // always settled by an admin
  }
}
