import { Types } from 'mongoose';
import { AppError } from '../../utils/errors.js';
import { isFancy, isHighSide, lineToRun } from '../markets/fancy.js';
import { Market } from '../markets/market.model.js';
import { Bet, OPEN_BET_STATUSES, riskOf, sideOf } from './bet.model.js';

/** marketId → selectionId → tokens (minor units) the user is up (+) or down (−) if that selection wins. */
export type MatchPositions = Record<string, Record<string, number>>;

/**
 * The user's book on one match, from open singles (accumulators depend on other matches, so they
 * aren't part of a market's book). A back on X makes X's winnings and loses the stake elsewhere;
 * a lay on X loses the liability if X wins and makes the backer's stake otherwise.
 */
export async function matchPositions(userId: string, matchId: string): Promise<MatchPositions> {
  if (!Types.ObjectId.isValid(matchId)) throw AppError.notFound('Match');
  const bets = await Bet.find({ userId: new Types.ObjectId(userId), kind: 'SINGLE', status: { $in: OPEN_BET_STATUSES }, 'legs.matchId': new Types.ObjectId(matchId) })
    .select('side stake liability potentialReturn legs.marketId legs.selectionId')
    .lean();
  if (bets.length === 0) return {};
  const marketIds = [...new Set(bets.map((b) => b.legs[0]?.marketId.toString()).filter((id): id is string => Boolean(id)))];
  const markets = await Market.find({ _id: { $in: marketIds.map((id) => new Types.ObjectId(id)) } }).select('selections.id').lean();
  const out: MatchPositions = Object.fromEntries(markets.map((m) => [m._id.toString(), Object.fromEntries(m.selections.map((s) => [s.id, 0]))]));
  for (const bet of bets) {
    const leg = bet.legs[0];
    const book = leg ? out[leg.marketId.toString()] : undefined;
    if (!leg || !book) continue;
    const lay = sideOf(bet) === 'LAY';
    const ifPicked = lay ? -riskOf(bet) : bet.potentialReturn - bet.stake;
    const otherwise = lay ? bet.stake : -riskOf(bet);
    for (const id of Object.keys(book)) book[id] = (book[id] ?? 0) + (id === leg.selectionId ? ifPicked : otherwise);
  }
  return out;
}

export interface RunPositionRow {
  /** First run of the range. */
  from: number;
  /** Last run of the range, or null for "and above". */
  to: number | null;
  /** Tokens (minor units) the user is up (+) or down (−) if the final number lands in this range. */
  pnl: number;
}

export interface RunPosition {
  marketId: string;
  bets: number;
  rows: RunPositionRow[];
}

/**
 * A session's run position, as exchanges show it behind the book icon: what the user's open bets
 * on one fancy market make or lose for every range of final numbers, across all the runs they
 * were struck at. Yes at R wins from R up; No at R wins below R.
 */
export async function runPosition(userId: string, marketId: string): Promise<RunPosition> {
  if (!Types.ObjectId.isValid(marketId)) throw AppError.notFound('Market');
  const market = await Market.findById(marketId).select('type').lean();
  if (!market) throw AppError.notFound('Market');
  if (!isFancy(market.type)) throw AppError.badRequest('Run positions are only for session (fancy) markets');
  const bets = await Bet.find({ userId: new Types.ObjectId(userId), kind: 'SINGLE', status: { $in: OPEN_BET_STATUSES }, 'legs.marketId': market._id })
    .select('side stake liability potentialReturn legs.selectionId legs.lineX10')
    .lean();
  const legs = bets.flatMap((b) => {
    const leg = b.legs[0];
    if (!leg || typeof leg.lineX10 !== 'number') return [];
    return [{ high: isHighSide(leg.selectionId), run: lineToRun(leg.lineX10), profit: b.potentialReturn - riskOf(b), risk: riskOf(b) }];
  });
  if (legs.length === 0) return { marketId, bets: 0, rows: [] };

  const pnlAt = (v: number): number => legs.reduce((sum, l) => sum + ((l.high ? v >= l.run : v < l.run) ? l.profit : -l.risk), 0);
  const runs = [...new Set(legs.map((l) => l.run))].sort((a, b) => a - b);
  const rows: RunPositionRow[] = [];
  const push = (from: number, to: number | null, pnl: number) => {
    const last = rows.at(-1);
    // Neighbouring ranges that pay the same read as one.
    if (last && last.pnl === pnl) last.to = to;
    else rows.push({ from, to, pnl });
  };
  const first = runs[0] as number;
  if (first > 0) push(0, first - 1, pnlAt(first - 1));
  runs.forEach((run, i) => {
    const next = runs[i + 1];
    push(run, next === undefined ? null : next - 1, pnlAt(run));
  });
  return { marketId, bets: legs.length, rows };
}
