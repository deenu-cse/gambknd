import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getReplayStore } from '../../providers/cricket/index.js';
import { replayScripts } from '../../providers/cricket/replay/scripts.js';
import { createStaff, registerAgent, useTestApp } from '../../tests/helpers.js';
import { replayTick } from '../../workers/poller.js';
import { Bet } from '../bets/bet.model.js';
import { setAcceptanceScheduler } from '../bets/placement.service.js';
import { clearMatchChangeHandlers, registerMatchChangeHandler } from '../matches/matchEvents.js';
import { Match } from '../matches/match.model.js';
import { settleMarket } from '../settlement/settlement.service.js';
import { onMatchChange, setReopenScheduler } from './engine.js';
import { fancyLegWins, fancyLines, isFancy, lineToRun, runToLine } from './fancy.js';
import type { MarketBook } from './liability.js';
import { Market, type IMarket } from './market.model.js';
import { probOver } from './odds/probability.js';
import type { PricingContext } from './pricing/context.js';
import { twoWay, type MarketDefinition, type MarketLike } from './pricing/definition.js';

// ── Pure: centring, floor, shading, leg results ────────────────────────────

function normalDef(mean: number, sd: number, banked = 0): MarketDefinition {
  return {
    types: ['SESSION_RUNS'],
    specs: () => [],
    price: (m) => (m.lineX10 === null ? null : twoWay(probOver(mean, sd, m.lineX10), ['yes', 'no'])),
    shouldClose: () => false,
    banked: () => banked,
  };
}

const like: MarketLike = {
  key: 'SESSION_RUNS:1:10',
  type: 'SESSION_RUNS',
  params: { innings: 1, overs: 10 },
  selections: [
    { id: 'yes', teamKey: null, playerId: null, status: 'ACTIVE' },
    { id: 'no', teamKey: null, playerId: null, status: 'ACTIVE' },
  ],
  lineX10: 805,
  status: 'OPEN',
  inPlay: true,
};
const ctx = {} as PricingContext;
const noBook: MarketBook | null = null;
const opts = { maxLiability: 100_000_00, shadingStartBps: 5_000 };

describe('fancy lines', () => {
  it('centres No and Yes one run apart on the median, from any starting line', () => {
    for (const start of [5, 805, 1645, 3005]) {
      const lines = fancyLines(normalDef(164.3, 10), { ...like, lineX10: start }, ctx, noBook, opts)!;
      expect(lines).toMatchObject({ noRun: 164, yesRun: 165 });
      // The gap (exactly 164) belongs to nobody, so the two sides add up to less than one.
      expect(lines.pNo + lines.pYes).toBeLessThan(1);
      expect(Math.abs(lines.pNo - lines.pYes)).toBeLessThan(0.05);
    }
  });

  it('never offers a No run that is already beaten', () => {
    // 170 already on the board while the model still says 150: No must stay possible.
    expect(fancyLines(normalDef(150, 5, 170), like, ctx, noBook, opts)).toMatchObject({ noRun: 171, yesRun: 172 });
  });

  it('moves the pair with the money', () => {
    const def = normalDef(164.3, 10);
    const longYes: MarketBook = { totalStake: 0, bets: 9, worstCaseLoss: { yes: opts.maxLiability, no: 0 } };
    const longNo: MarketBook = { totalStake: 0, bets: 9, worstCaseLoss: { yes: 0, no: opts.maxLiability * 0.75 } };
    expect(fancyLines(def, like, ctx, longYes, opts)).toMatchObject({ noRun: 167, yesRun: 168 });
    expect(fancyLines(def, like, ctx, longNo, opts)).toMatchObject({ noRun: 162, yesRun: 163 });
  });

  it('is null when the model cannot price', () => {
    const def: MarketDefinition = { ...normalDef(1, 1), price: () => null };
    expect(fancyLines(def, like, ctx, noBook, opts)).toBeNull();
  });

  it('settles a leg at its own run: Yes at the run or more, No below it', () => {
    expect([runToLine(165), lineToRun(1645)]).toEqual([1645, 165]);
    expect(fancyLegWins('yes', runToLine(165), 165)).toBe(true);
    expect(fancyLegWins('yes', runToLine(165), 164)).toBe(false);
    expect(fancyLegWins('no', runToLine(164), 163)).toBe(true);
    expect(fancyLegWins('no', runToLine(164), 164)).toBe(false);
    expect(fancyLegWins('over', runToLine(10), 12)).toBe(true);
    expect(fancyLegWins('draw', runToLine(10), 12)).toBeNull();
  });
});

// ── Through the API: lines on screen, bets at a run, settlement per run ────

const { app } = useTestApp();
const scripts = replayScripts();

beforeAll(() => {
  registerMatchChangeHandler('markets', onMatchChange);
  setReopenScheduler(() => Promise.resolve());
  setAcceptanceScheduler(() => Promise.resolve());
});
afterAll(() => clearMatchChangeHandlers());

async function preMatch() {
  const session = await getReplayStore().create({ scriptId: scripts[0]!.id, intervalMs: 1000, startInSec: 3600, seed: 'fancy-seed' });
  await replayTick(Date.now());
  const match = (await Match.findOne({ 'providerRef.id': session.providerId }).lean())!;
  return match._id.toString();
}

const session = async (matchId: string): Promise<IMarket> => (await Market.findOne({ matchId, key: 'SESSION_RUNS:1:6' }).lean())!;
const side = (m: IMarket, id: string) => m.selections.find((s) => s.id === id)!;

function slip(m: IMarket, id: string, stake: number, lineX10?: number) {
  const s = side(m, id);
  return { marketId: m._id.toString(), selectionId: id, odds: s.odds, ...(lineX10 === undefined ? {} : { lineX10 }), stake, idempotencyKey: randomUUID() };
}

async function admin() {
  const staff = await createStaff('admin');
  const agent = request.agent(app());
  await agent.post('/api/admin/auth/login').send({ email: staff.email, password: staff.password }).expect(200);
  return agent;
}

describe('fancy markets through the API', () => {
  it('shows each side its own run at rate 100', async () => {
    const matchId = await preMatch();
    const markets = (await request(app()).get(`/api/matches/${matchId}/markets`).expect(200)).body.data as Array<{ type: string; lineX10: number; selections: Array<{ id: string; odds: number; lineX10: number | null }> }>;
    const fancy = markets.filter((m) => isFancy(m.type));
    expect(fancy.length).toBeGreaterThan(0);
    for (const m of fancy) {
      const yes = m.selections.find((s) => s.id === 'yes' || s.id === 'over')!;
      const no = m.selections.find((s) => s.id === 'no' || s.id === 'under')!;
      expect([yes.odds, no.odds]).toEqual([200, 200]);
      expect(yes.lineX10! - no.lineX10!).toBe(10);
      expect(m.lineX10).toBe(yes.lineX10);
    }
    const winner = markets.find((m) => m.type === 'MATCH_WINNER')!;
    expect(winner.selections.every((s) => s.lineX10 === null)).toBe(true);
  });

  it('takes a session bet only at the run the user saw', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const m = await session(matchId);
    const no = side(m, 'no');

    const missing = await agent.post('/api/bets').send(slip(m, 'no', 10_00)).expect(400);
    expect(missing.body.error.message).toMatch(/refresh/i);
    const stale = await agent.post('/api/bets').send(slip(m, 'no', 10_00, no.lineX10! + 20)).expect(409);
    expect(stale.body.error.code).toBe('ODDS_CHANGED');
    expect(stale.body.error.details.legs).toContainEqual(expect.objectContaining({ requestedLineX10: no.lineX10! + 20, currentLineX10: no.lineX10 }));

    const bet = (await agent.post('/api/bets').send(slip(m, 'no', 10_00, no.lineX10!)).expect(201)).body.data;
    expect(bet.legs[0]).toMatchObject({ selectionId: 'no', lineX10: no.lineX10, odds: 200 });
    // Even money: a No bet risks its stake to win the same again.
    expect(bet.potentialReturn).toBe(20_00);
  });

  it('settles every bet at its own run: a middle can pay both sides', async () => {
    const matchId = await preMatch();
    const { agent: alice } = await registerAgent(app());
    const { agent: bob } = await registerAgent(app());
    const m = await session(matchId);
    const yesRun = lineToRun(side(m, 'yes').lineX10!);
    const aliceBet = (await alice.post('/api/bets').send(slip(m, 'yes', 10_00, runToLine(yesRun))).expect(201)).body.data;

    // The line moves on (as it would after a few balls); Bob takes No five runs higher.
    await Market.updateOne(
      { _id: m._id },
      { $set: { 'selections.0.lineX10': runToLine(yesRun + 5), 'selections.1.lineX10': runToLine(yesRun + 4), lineX10: runToLine(yesRun + 5) } },
    );
    const moved = await session(matchId);
    const bobBet = (await bob.post('/api/bets').send(slip(moved, 'no', 10_00, runToLine(yesRun + 4))).expect(201)).body.data;

    const adm = await admin();
    // Sessions settle from the final number; naming a winner alone is not enough.
    await adm.post(`/api/admin/markets/${m._id.toString()}/settle`).send({ winningSelectionIds: ['yes'], reason: 'Final score from the scorecard' }).expect(400);
    await adm.post(`/api/admin/markets/${m._id.toString()}/settle`).send({ settledValue: yesRun + 2, reason: 'Final score from the scorecard' }).expect(200);

    expect((await Bet.findById(aliceBet.id).lean())?.status).toBe('WON'); // Yes at yesRun, final yesRun + 2
    expect((await Bet.findById(bobBet.id).lean())?.status).toBe('WON'); // No at yesRun + 4, final below it
  });

  it('shows the run position across every run the user took', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const m = await session(matchId);
    const r = lineToRun(side(m, 'yes').lineX10!);
    await agent.post('/api/bets').send(slip(m, 'yes', 10_00, runToLine(r))).expect(201);
    await Market.updateOne({ _id: m._id }, { $set: { 'selections.0.lineX10': runToLine(r + 5), 'selections.1.lineX10': runToLine(r + 4) } });
    await agent.post('/api/bets').send(slip(await session(matchId), 'no', 10_00, runToLine(r + 4))).expect(201);

    const book = (await agent.get(`/api/bets/run-position?marketId=${m._id.toString()}`).expect(200)).body.data;
    expect(book).toEqual({
      marketId: m._id.toString(),
      bets: 2,
      rows: [
        { from: 0, to: r - 1, pnl: 0 }, // Yes lost, No won
        { from: r, to: r + 3, pnl: 20_00 }, // the middle: both win
        { from: r + 4, to: null, pnl: 0 }, // Yes won, No lost
      ],
    });
    const winner = (await Market.findOne({ matchId, key: 'MATCH_WINNER' }).lean())!;
    await agent.get(`/api/bets/run-position?marketId=${winner._id.toString()}`).expect(400);
    const { agent: other } = await registerAgent(app());
    expect((await other.get(`/api/bets/run-position?marketId=${m._id.toString()}`).expect(200)).body.data).toEqual({ marketId: m._id.toString(), bets: 0, rows: [] });
  });

  it('a session cut short only settles the runs its score already passed', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const m = await session(matchId);
    const yesRun = lineToRun(side(m, 'yes').lineX10!);
    const noRun = lineToRun(side(m, 'no').lineX10!);
    const yesBet = (await agent.post('/api/bets').send(slip(m, 'yes', 10_00, runToLine(yesRun))).expect(201)).body.data;
    const noBet = (await agent.post('/api/bets').send(slip(m, 'no', 10_00, runToLine(noRun))).expect(201)).body.data;

    // Rain at yesRun: Yes at yesRun is already won; No at noRun (one below) already lost.
    await settleMarket(m._id.toString(), { winningSelectionIds: ['yes'], deadHeatWays: 1, isVoid: false, reason: 'rain', settledValue: yesRun, voidSelectionIds: [], atLeast: true });
    expect((await Bet.findById(yesBet.id).lean())?.status).toBe('WON');
    expect((await Bet.findById(noBet.id).lean())?.status).toBe('LOST');

    // Same rain at noRun − 1: neither run was reached, so both bets come back.
    const matchId2 = await preMatch();
    const m2 = await session(matchId2);
    const y2 = (await agent.post('/api/bets').send(slip(m2, 'yes', 10_00, side(m2, 'yes').lineX10!)).expect(201)).body.data;
    const n2 = (await agent.post('/api/bets').send(slip(m2, 'no', 10_00, side(m2, 'no').lineX10!)).expect(201)).body.data;
    await settleMarket(m2._id.toString(), { winningSelectionIds: [], deadHeatWays: 1, isVoid: false, reason: 'rain', settledValue: lineToRun(side(m2, 'no').lineX10!) - 1, voidSelectionIds: [], atLeast: true });
    expect((await Bet.findById(y2.id).lean())?.status).toBe('VOID');
    expect((await Bet.findById(n2.id).lean())?.status).toBe('VOID');
  });
});
