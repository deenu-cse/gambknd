import { Types } from 'mongoose';
import { Bet } from './bet.model.js';

export interface PnlMarket {
  marketName: string;
  marketType: string;
  pnl: number;
  bets: number;
}

export interface PnlMatch {
  /** null for combo bets, which span several matches. */
  matchId: string | null;
  matchTitle: string;
  pnl: number;
  bets: number;
  lastSettledAt: Date;
  markets: PnlMarket[];
}

/**
 * Betting profit and loss over a period, by match and then by market: what each settled bet paid
 * back minus what it put at risk (the stake, or a lay's liability). Voids and rejections don't
 * count; combos are grouped together because they belong to no single match.
 */
export async function bettingPnl(userId: string, from: Date, to: Date): Promise<PnlMatch[]> {
  const rows = await Bet.aggregate<{ _id: { matchId: Types.ObjectId | null; marketName: string; marketType: string }; matchTitle: string; pnl: number; bets: number; last: Date }>([
    { $match: { userId: new Types.ObjectId(userId), status: { $in: ['WON', 'LOST', 'CASHED_OUT'] }, settledAt: { $gte: from, $lte: to } } },
    {
      $project: {
        settledAt: 1,
        pnl: { $subtract: ['$payout', { $ifNull: ['$liability', '$stake'] }] },
        combo: { $eq: ['$kind', 'ACCA'] },
        first: { $arrayElemAt: ['$legs', 0] },
      },
    },
    {
      $group: {
        _id: {
          matchId: { $cond: ['$combo', null, '$first.matchId'] },
          marketName: { $cond: ['$combo', 'Combo bets', '$first.marketName'] },
          marketType: { $cond: ['$combo', 'ACCA', '$first.marketType'] },
        },
        matchTitle: { $first: { $cond: ['$combo', 'Combo bets', '$first.matchTitle'] } },
        pnl: { $sum: '$pnl' },
        bets: { $sum: 1 },
        last: { $max: '$settledAt' },
      },
    },
  ]);

  const byMatch = new Map<string, PnlMatch>();
  for (const r of rows) {
    const key = r._id.matchId?.toString() ?? 'combo';
    const entry = byMatch.get(key) ?? { matchId: r._id.matchId?.toString() ?? null, matchTitle: r.matchTitle, pnl: 0, bets: 0, lastSettledAt: r.last, markets: [] };
    entry.pnl += r.pnl;
    entry.bets += r.bets;
    if (r.last > entry.lastSettledAt) entry.lastSettledAt = r.last;
    entry.markets.push({ marketName: r._id.marketName, marketType: r._id.marketType, pnl: r.pnl, bets: r.bets });
    byMatch.set(key, entry);
  }
  return [...byMatch.values()]
    .map((m) => ({ ...m, markets: m.markets.sort((a, b) => a.marketName.localeCompare(b.marketName)) }))
    .sort((a, b) => b.lastSettledAt.getTime() - a.lastSettledAt.getTime());
}
