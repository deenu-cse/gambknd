import type { MarketBook } from './liability.js';
import { toBps } from './odds/probability.js';
import type { PricingContext } from './pricing/context.js';
import type { MarketDefinition, MarketLike } from './pricing/definition.js';
import type { MarketType } from './types.js';

/**
 * Fancy (session) markets, Indian-exchange style. Each market shows a No run and a Yes run, both at
 * rate 100 (even money), and the pair moves with the game on every ball: "No 164" wins when the final
 * number is below 164, "Yes 165" wins at 165 or more, and exactly 164 loses both — that one-run gap
 * is the house edge. Every bet keeps the run it was struck at (leg.lineX10, an x.5 line) and is
 * settled against the final number, so bets taken at different runs on one market all settle right.
 */
export const FANCY_TYPES: ReadonlySet<string> = new Set<MarketType>(['SESSION_RUNS', 'INNINGS_TOTAL', 'NEXT_OVER_RUNS', 'FALL_OF_NEXT_WICKET', 'PLAYER_RUNS']);

export function isFancy(type: string): boolean {
  return FANCY_TYPES.has(type);
}

const HIGH = new Set(['yes', 'over']);
const LOW = new Set(['no', 'under']);

/** Yes / Over: wins on a high number. */
export function isHighSide(selectionId: string): boolean {
  return HIGH.has(selectionId);
}

/** No / Under: wins on a low number. */
export function isLowSide(selectionId: string): boolean {
  return LOW.has(selectionId);
}

/** Both sides are offered at even money (rate 100); the gap between the runs is the margin. */
export const FANCY_ODDS = 200;

/** Run R as an x.5 line: Yes at R wins above R − 0.5, No at R wins below it. */
export function runToLine(run: number): number {
  return run * 10 - 5;
}

export function lineToRun(lineX10: number): number {
  return Math.ceil(lineX10 / 10);
}

/**
 * Did a fancy leg win, given the final number? Lines are always x.5, so there is no tie.
 * null for a selection that is neither side.
 */
export function fancyLegWins(selectionId: string, lineX10: number, value: number): boolean | null {
  if (isHighSide(selectionId)) return value * 10 > lineX10;
  if (isLowSide(selectionId)) return value * 10 < lineX10;
  return null;
}

/** How far the pair moves, in runs, when one side's liability reaches the market maximum. */
const MAX_SHADE_RUNS = 3;
/** Bound on the centring search; real numbers stay far below it. */
const MAX_STEPS = 600;

export interface FancyLines {
  noRun: number;
  yesRun: number;
  /** Fair chance that each side wins at these runs (they sum to less than 1: the gap). */
  pNo: number;
  pYes: number;
}

function severity(loss: number, threshold: number, max: number): number {
  if (loss <= threshold) return 0;
  return Math.min(1, (loss - threshold) / Math.max(1, max - threshold));
}

/**
 * Centres the No/Yes runs on the model: the No run R is the one where "below R" and "R + 1 or more"
 * are closest to even, then the pair moves up while the book is long on Yes (down while long on No),
 * the way a bookmaker moves a session line with the money. The No run never falls to a number
 * already reached, so No can still win. null when the model can't price the market.
 */
export function fancyLines(
  def: MarketDefinition,
  m: MarketLike,
  ctx: PricingContext,
  book: MarketBook | null,
  opts: { maxLiability: number; shadingStartBps: number },
): FancyLines | null {
  const hi = m.selections.find((s) => isHighSide(s.id))?.id;
  const lo = m.selections.find((s) => isLowSide(s.id))?.id;
  if (!hi || !lo) return null;
  const memo = new Map<number, number | null>();
  /** P(final ≥ r) */
  const atLeast = (r: number): number | null => {
    if (!memo.has(r)) memo.set(r, def.price({ ...m, lineX10: runToLine(r) }, ctx)?.[hi] ?? null);
    return memo.get(r) ?? null;
  };
  /** P(No wins at r) − P(Yes wins at r + 1): rises with r. */
  const imbalance = (r: number): number | null => {
    const a = atLeast(r);
    const b = atLeast(r + 1);
    return a === null || b === null ? null : 1 - a - b;
  };

  const floor = Math.max(1, (def.banked?.(m, ctx) ?? 0) + 1);
  let r = Math.max(floor, m.lineX10 === null ? floor : lineToRun(m.lineX10) - 1);
  if (imbalance(r) === null) return null;
  let steps = 0;
  // Smallest r at or above the floor where No is at least as likely as Yes.
  while (steps++ < MAX_STEPS && (imbalance(r) ?? 0) < 0) r += 1;
  while (steps++ < MAX_STEPS && r > floor && (imbalance(r - 1) ?? -1) >= 0) r -= 1;
  if (r > floor && Math.abs(imbalance(r - 1) ?? Infinity) < Math.abs(imbalance(r) ?? Infinity)) r -= 1;

  if (book && opts.maxLiability > 0) {
    const threshold = (opts.maxLiability * opts.shadingStartBps) / 10_000;
    const up = Math.ceil(severity(book.worstCaseLoss[hi] ?? 0, threshold, opts.maxLiability) * MAX_SHADE_RUNS);
    const down = Math.ceil(severity(book.worstCaseLoss[lo] ?? 0, threshold, opts.maxLiability) * MAX_SHADE_RUNS);
    r = Math.max(floor, r + up - down);
  }

  const noAt = atLeast(r);
  const yesAt = atLeast(r + 1);
  if (noAt === null || yesAt === null) return null;
  return { noRun: r, yesRun: r + 1, pNo: 1 - noAt, pYes: yesAt };
}

/** Fair probabilities of the two sides in basis points, for the admin view and the one-sided check. */
export function fancyFairBps(lines: FancyLines, hi: string, lo: string): Record<string, number> {
  return { [hi]: toBps(lines.pYes), [lo]: toBps(lines.pNo) };
}
