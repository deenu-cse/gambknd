import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getReplayStore } from '../../providers/cricket/index.js';
import { replayScripts } from '../../providers/cricket/replay/scripts.js';
import { registerAgent, useTestApp } from '../../tests/helpers.js';
import { replayTick } from '../../workers/poller.js';
import { SYSTEM_ACTOR } from '../audit/audit.service.js';
import { onMatchChange, setReopenScheduler } from '../markets/engine.js';
import { layOdds } from '../markets/lay.js';
import { getBook } from '../markets/liability.js';
import { Market, type IMarket } from '../markets/market.model.js';
import { clearMatchChangeHandlers, registerMatchChangeHandler } from '../matches/matchEvents.js';
import { Match } from '../matches/match.model.js';
import { DEFAULT_SETTINGS } from '../settings/settings.model.js';
import { manualSettle } from '../settlement/settlement.service.js';
import { runReconciliation } from '../wallet/reconciliation.service.js';
import { setAcceptanceScheduler } from './placement.service.js';

const { app } = useTestApp();
const WELCOME = DEFAULT_SETTINGS.welcomeBonus;
const script = replayScripts()[0]!;

beforeAll(() => {
  registerMatchChangeHandler('markets', onMatchChange);
  setReopenScheduler(() => Promise.resolve());
  setAcceptanceScheduler(() => Promise.resolve());
});
afterAll(() => clearMatchChangeHandlers());

async function preMatch(): Promise<string> {
  const session = await getReplayStore().create({ scriptId: script.id, intervalMs: 1000, startInSec: 3600, seed: 'test-seed' });
  await replayTick(Date.now());
  return (await Match.findOne({ 'providerRef.id': session.providerId }).lean())!._id.toString();
}
const market = async (matchId: string, key: string): Promise<IMarket> => (await Market.findOne({ matchId, key }).lean())!;
const wallet = async (agent: request.Agent) => (await agent.get('/api/wallet').expect(200)).body.data as { balance: number; locked: number; available: number };

function lay(m: IMarket, stake: number, sel = 0, odds?: number) {
  const s = m.selections[sel]!;
  return { marketId: m._id.toString(), selectionId: s.id, odds: odds ?? layOdds(m, s)!, stake, side: 'LAY', idempotencyKey: randomUUID() };
}

describe('lay bets', () => {
  it('offers a lay price above the back price on match winner and bookmaker only', async () => {
    const matchId = await preMatch();
    const res = await request(app()).get(`/api/matches/${matchId}/markets`).expect(200);
    const markets = res.body.data as Array<{ type: string; selections: Array<{ odds: number; layOdds: number | null }> }>;
    const layable = new Set(['MATCH_WINNER', 'BOOKMAKER']);
    expect(markets.filter((m) => layable.has(m.type))).toHaveLength(2);
    for (const m of markets.filter((x) => layable.has(x.type))) for (const s of m.selections) expect(s.layOdds).toBeGreaterThan(s.odds);
    for (const m of markets.filter((x) => !layable.has(x.type))) expect(m.selections.every((s) => s.layOdds === null)).toBe(true);
  });

  it('locks the liability, not the stake, and shows it on the bet', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    const body = lay(mw, 100_00);
    const liability = Math.floor((100_00 * (body.odds - 100)) / 100);
    const res = await agent.post('/api/bets').send(body).expect(201);
    expect(res.body.data).toMatchObject({ side: 'LAY', stake: 100_00, liability, odds: body.odds, potentialReturn: liability + 100_00, status: 'ACCEPTED' });
    expect(await wallet(agent)).toMatchObject({ balance: WELCOME, locked: liability, available: WELCOME - liability });

    // The house is now backing that selection: it pays out if anything else wins.
    const book = await getBook(mw._id.toString(), mw.selections.map((s) => s.id));
    expect(book.totalStake).toBe(liability);
    expect(book.worstCaseLoss[mw.selections[1]!.id]).toBe(100_00);
    expect(book.worstCaseLoss[mw.selections[0]!.id]).toBe(-liability);
  });

  it('wins the backer stake when the selection loses', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    const placed = (await agent.post('/api/bets').send(lay(mw, 50_00)).expect(201)).body.data as { id: string; liability: number };
    await manualSettle(SYSTEM_ACTOR, mw._id.toString(), { winningSelectionIds: [mw.selections[1]!.id], reason: 'Other team won' });
    const bet = (await agent.get(`/api/bets/${placed.id}`).expect(200)).body.data;
    expect(bet).toMatchObject({ status: 'WON', payout: placed.liability + 50_00 });
    expect(await wallet(agent)).toMatchObject({ balance: WELCOME + 50_00, locked: 0 });
  });

  it('pays the liability when the selection wins', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    const placed = (await agent.post('/api/bets').send(lay(mw, 50_00)).expect(201)).body.data as { id: string; liability: number };
    await manualSettle(SYSTEM_ACTOR, mw._id.toString(), { winningSelectionIds: [mw.selections[0]!.id], reason: 'Laid team won' });
    expect((await agent.get(`/api/bets/${placed.id}`).expect(200)).body.data).toMatchObject({ status: 'LOST', payout: 0 });
    expect(await wallet(agent)).toMatchObject({ balance: WELCOME - placed.liability, locked: 0 });
  });

  it('refunds the liability when the market is void, and the books still balance', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    await agent.post('/api/bets').send(lay(mw, 20_00)).expect(201);
    await manualSettle(SYSTEM_ACTOR, mw._id.toString(), { void: true, reason: 'Abandoned' });
    expect(await wallet(agent)).toMatchObject({ balance: WELCOME, locked: 0, available: WELCOME });
    const run = await runReconciliation('manual');
    expect(run.status).toBe('clean');
  });

  it('refuses lays that markets or slips do not allow', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    const total = await market(matchId, 'INNINGS_TOTAL:1');
    const notLayable = { marketId: total._id.toString(), selectionId: total.selections[0]!.id, odds: total.selections[0]!.odds, stake: 10_00, side: 'LAY', idempotencyKey: randomUUID() };
    expect((await agent.post('/api/bets').send(notLayable).expect(422)).body.error.code).toBe('LAY_UNAVAILABLE');

    const other = await market(await preMatch(), 'MATCH_WINNER');
    const acca = {
      legs: [lay(mw, 1).selectionId, lay(other, 1).selectionId].map((selectionId, i) => {
        const m = i === 0 ? mw : other;
        return { marketId: m._id.toString(), selectionId, odds: layOdds(m, m.selections[0]!)! };
      }),
      stake: 10_00,
      side: 'LAY',
      idempotencyKey: randomUUID(),
    };
    expect((await agent.post('/api/bets').send(acca).expect(400)).body.error.message).toMatch(/singles only/);

    // Asking to lay below today's lay price is asking for a better price than is on offer.
    const cheap = lay(mw, 10_00, 0, mw.selections[0]!.odds);
    const changed = (await agent.post('/api/bets').send(cheap).expect(409)).body.error;
    expect(changed.code).toBe('ODDS_CHANGED');
    expect(await wallet(agent)).toMatchObject({ locked: 0, available: WELCOME });
  });

  it('cannot be cashed out', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const placed = (await agent.post('/api/bets').send(lay(await market(matchId, 'MATCH_WINNER'), 10_00)).expect(201)).body.data as { id: string };
    expect((await agent.get(`/api/bets/${placed.id}/cashout-quote`).expect(422)).body.error.code).toBe('CASHOUT_UNAVAILABLE');
  });
});

describe('book (positions)', () => {
  it('nets backs and lays per selection, from open singles on the match', async () => {
    const matchId = await preMatch();
    const { agent } = await registerAgent(app());
    const mw = await market(matchId, 'MATCH_WINNER');
    const [a, b] = mw.selections as [IMarket['selections'][number], IMarket['selections'][number]];
    const back = (await agent.post('/api/bets').send({ marketId: mw._id.toString(), selectionId: a.id, odds: a.odds, stake: 100_00, idempotencyKey: randomUUID() }).expect(201)).body.data;
    const laid = (await agent.post('/api/bets').send(lay(mw, 40_00)).expect(201)).body.data;

    const book = (await agent.get(`/api/bets/positions?matchId=${matchId}`).expect(200)).body.data as Record<string, Record<string, number>>;
    const ifA = back.potentialReturn - back.stake - laid.liability;
    const ifB = -back.stake + laid.stake;
    expect(book[mw._id.toString()]).toEqual({ [a.id]: ifA, [b.id]: ifB });
  });

  it('is empty for a match without bets', async () => {
    const { agent } = await registerAgent(app());
    expect((await agent.get(`/api/bets/positions?matchId=${await preMatch()}`).expect(200)).body.data).toEqual({});
  });
});
