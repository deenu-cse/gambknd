import type { IMarket, ISelection } from './market.model.js';
import { layOddsFromProbability } from './odds/margin.js';

/** Markets that can be laid. Lines and sessions are two-way already, so they use their own Yes/No sides. */
export const LAYABLE_MARKET_TYPES: ReadonlySet<string> = new Set(['MATCH_WINNER', 'BOOKMAKER']);

/**
 * Today's lay price for a selection, or null when it can't be laid. Derived from the fair
 * probability with half the market's margin, so it always sits above fair and above the back price.
 */
export function layOdds(market: Pick<IMarket, 'type' | 'marginBps'>, selection: Pick<ISelection, 'odds' | 'probabilityBps' | 'status'>): number | null {
  if (!LAYABLE_MARKET_TYPES.has(market.type) || selection.status !== 'ACTIVE' || selection.probabilityBps <= 0) return null;
  return layOddsFromProbability(selection.probabilityBps, Math.floor(market.marginBps / 2), selection.odds);
}
