import { Types } from 'mongoose';
import { AppError } from '../../utils/errors.js';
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
