import { FANCY_ODDS, fancyFairBps, fancyLines, isFancy, isHighSide, isLowSide, runToLine } from './fancy.js';
import { normalizeBps, priceSelections } from './odds/margin.js';
import { applyLiabilityShading } from './odds/shading.js';
import type { MarketBook } from './liability.js';
import type { IMarket, ISelection } from './market.model.js';
import type { PricingContext } from './pricing/context.js';
import type { MarketDefinition, MarketLike } from './pricing/definition.js';
import { definitionFor } from './pricing/registry.js';
import { BALL_REASONS, type MarketStatus, type SuspendReason } from './types.js';

export interface EvalSettings {
  oneSidedThresholdBps: number;
  shadingStartBps: number;
  shadingMaxBoostBps: number;
}

export interface EvalInput {
  /** A delivery just happened (and what kind), or null. */
  ball: { reason: 'BALL' | 'WICKET' | 'BOUNDARY'; token: string } | null;
  /** The reopen job may lift ball suspensions carrying this token. */
  reopenToken: string | null;
  book: MarketBook | null;
  settings: EvalSettings;
}

export interface MarketPatch {
  status: MarketStatus;
  suspendReason: SuspendReason | null;
  suspendToken: string | null;
  selections: ISelection[];
  /** Fancy markets move their line with the game; every other market keeps the one it opened with. */
  lineX10: number | null;
  closedAt: Date | null;
  lastPricedAt: Date | null;
  kind: 'status' | 'odds' | null;
}

/**
 * Fancy pricing: both sides at rate 100, the No and Yes runs re-centred on the model every pass.
 * The stored probabilities are the fair chances at those runs (the gap keeps them under 100%).
 */
function priceFancy(m: IMarket, ctx: PricingContext, input: EvalInput, def: MarketDefinition, like: MarketLike): { selections: ISelection[]; fair: Record<string, number>; lineX10: number } | null {
  const hi = m.selections.find((s) => isHighSide(s.id) && s.status === 'ACTIVE')?.id;
  const lo = m.selections.find((s) => isLowSide(s.id) && s.status === 'ACTIVE')?.id;
  if (!hi || !lo) return null;
  const lines = fancyLines(def, like, ctx, input.book, { maxLiability: m.maxLiability, shadingStartBps: input.settings.shadingStartBps });
  if (!lines) return null;
  const fair = fancyFairBps(lines, hi, lo);
  const selections = m.selections.map((s) => {
    if (s.id === hi) return { ...s, odds: FANCY_ODDS, lineX10: runToLine(lines.yesRun), probabilityBps: fair[hi] ?? 0 };
    if (s.id === lo) return { ...s, odds: FANCY_ODDS, lineX10: runToLine(lines.noRun), probabilityBps: fair[lo] ?? 0 };
    return s;
  });
  // The one-sided check compares the two sides with each other, not with the gap.
  return { selections, fair: normalizeBps(fair), lineX10: runToLine(lines.yesRun) };
}

const REVIEW = /\b(review|drs|third umpire|tv umpire)\b/i;

/**
 * Decides one market's next state from the match context. Pure: no I/O. Order matters:
 * close beats everything; an admin suspension is sticky; then match-level conditions;
 * then pricing problems; then the per-ball safety suspension; otherwise open.
 */
export function evaluateMarket(m: IMarket, ctx: PricingContext, input: EvalInput): MarketPatch | null {
  if (m.status === 'CLOSED' || m.status === 'SETTLED' || m.status === 'VOID') return null;
  const def = m.type === 'CUSTOM' ? null : definitionFor(m.type);
  const like = { key: m.key, type: m.type as Exclude<IMarket['type'], 'CUSTOM'>, params: m.params, selections: m.selections, lineX10: m.lineX10, status: m.status, inPlay: m.inPlay };
  const now = new Date();

  if (ctx.finished || (def && def.shouldClose(like, ctx))) {
    return { status: 'CLOSED', suspendReason: null, suspendToken: null, selections: m.selections, lineX10: m.lineX10, closedAt: now, lastPricedAt: m.lastPricedAt, kind: 'status' };
  }

  // ── Price ──
  let selections = m.selections;
  let fair: Record<string, number> | null = null;
  let lineX10 = m.lineX10;
  if (m.autoManaged && def && isFancy(m.type)) {
    const priced = priceFancy(m, ctx, input, def, like);
    if (priced) {
      ({ selections, fair, lineX10 } = priced);
    }
  } else if (m.autoManaged && def) {
    const raw = def.price(like, ctx);
    const active = m.selections.filter((s) => s.status === 'ACTIVE');
    if (raw && active.length >= 2) {
      fair = normalizeBps(Object.fromEntries(active.map((s) => [s.id, raw[s.id] ?? 0])));
      const shaded = input.book
        ? applyLiabilityShading(fair, input.book.worstCaseLoss, m.maxLiability, { startBps: input.settings.shadingStartBps, maxBoostBps: input.settings.shadingMaxBoostBps })
        : fair;
      const odds = priceSelections(shaded, m.marginBps);
      selections = m.selections.map((s) => (s.status === 'ACTIVE' ? { ...s, odds: odds[s.id] ?? s.odds, probabilityBps: fair?.[s.id] ?? 0 } : s));
    }
  }

  // ── Status ──
  let status: MarketStatus = 'OPEN';
  let reason: SuspendReason | null = null;
  let token: string | null = null;
  const ballSuspended = m.status === 'SUSPENDED' && m.suspendReason !== null && BALL_REASONS.includes(m.suspendReason);
  const { match } = ctx;

  if (m.status === 'SUSPENDED' && m.suspendReason === 'ADMIN') reason = 'ADMIN';
  else if (!match.bettingEnabled) reason = 'BETTING_DISABLED';
  else if (m.inPlay && match.stale) reason = 'STALE';
  else if (m.inPlay && match.status === 'RAIN_DELAY') reason = 'RAIN';
  else if (m.inPlay && REVIEW.test(match.statusText)) reason = 'REVIEW';
  else if (m.autoManaged && def && !fair) reason = 'NO_PRICE';
  else if (fair && Math.max(...Object.values(fair)) >= input.settings.oneSidedThresholdBps) reason = 'ONE_SIDED';
  else if (input.ball && m.inPlay) {
    reason = input.ball.reason;
    token = input.ball.token;
  } else if (ballSuspended && m.suspendToken !== input.reopenToken) {
    // Still inside the bet-safety window of an earlier delivery: only the reopen job lifts it.
    reason = m.suspendReason;
    token = m.suspendToken;
  }
  if (reason) status = 'SUSPENDED';

  const statusChanged = status !== m.status || reason !== m.suspendReason || token !== m.suspendToken;
  // A fancy line moving is a price change too: the runs on screen are part of the price.
  const oddsChanged = lineX10 !== m.lineX10 || selections.some((s, i) => s.odds !== m.selections[i]?.odds || (s.lineX10 ?? null) !== (m.selections[i]?.lineX10 ?? null));
  const probChanged = selections.some((s, i) => s.probabilityBps !== m.selections[i]?.probabilityBps);
  if (!statusChanged && !oddsChanged && !probChanged) return null;
  return {
    status,
    suspendReason: reason,
    suspendToken: token,
    selections,
    lineX10,
    closedAt: null,
    lastPricedAt: fair ? now : m.lastPricedAt,
    kind: statusChanged ? 'status' : oddsChanged ? 'odds' : null,
  };
}
