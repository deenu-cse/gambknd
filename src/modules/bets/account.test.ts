import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getReplayStore } from '../../providers/cricket/index.js';
import { replayScripts } from '../../providers/cricket/replay/scripts.js';
import { registerAgent, useTestApp } from '../../tests/helpers.js';
import { replayTick } from '../../workers/poller.js';
import { SYSTEM_ACTOR } from '../audit/audit.service.js';
import { onMatchChange, setReopenScheduler } from '../markets/engine.js';
import { layOdds } from '../markets/lay.js';
import { Market } from '../markets/market.model.js';
import { clearMatchChangeHandlers, registerMatchChangeHandler } from '../matches/matchEvents.js';
import { Match } from '../matches/match.model.js';
import { manualSettle } from '../settlement/settlement.service.js';
import { DEFAULT_STAKE_PRESETS } from '../users/user.model.js';
import { setAcceptanceScheduler } from './placement.service.js';

const { app } = useTestApp();

beforeAll(() => {
  registerMatchChangeHandler('markets', onMatchChange);
  setReopenScheduler(() => Promise.resolve());
  setAcceptanceScheduler(() => Promise.resolve());
});
afterAll(() => clearMatchChangeHandlers());

describe('stake settings', () => {
  it('starts with ten default quick stakes and saves the user\'s own', async () => {
    const { agent } = await registerAgent(app());
    const me = (await agent.get('/api/auth/me').expect(200)).body.data;
    expect(me.preferences.stakePresets).toEqual(DEFAULT_STAKE_PRESETS);

    const mine = [50, 100, 150, 200, 250, 300, 400, 500, 750, 1_000].map((t) => t * 100);
    const saved = (await agent.patch('/api/users/me/preferences').send({ stakePresets: mine }).expect(200)).body.data;
    expect(saved.preferences.stakePresets).toEqual(mine);
  });

  it('needs exactly ten whole-unit stakes inside the limits', async () => {
    const { agent } = await registerAgent(app());
    await agent.patch('/api/users/me/preferences').send({ stakePresets: [100] }).expect(400);
    await agent.patch('/api/users/me/preferences').send({ stakePresets: Array(10).fill(50) }).expect(400);
    await agent.patch('/api/users/me/preferences').send({ stakePresets: Array(10).fill(150.5) }).expect(400);
  });
});

describe('betting profit and loss', () => {
  it('reports each settled market by match: payout minus what was at risk', async () => {
    const session = await getReplayStore().create({ scriptId: replayScripts()[0]!.id, intervalMs: 1000, startInSec: 3600, seed: 'test-seed' });
    await replayTick(Date.now());
    const match = (await Match.findOne({ 'providerRef.id': session.providerId }).lean())!;
    const mw = (await Market.findOne({ matchId: match._id, key: 'MATCH_WINNER' }).lean())!;
    const [a, b] = mw.selections as [(typeof mw.selections)[number], (typeof mw.selections)[number]];
    const { agent } = await registerAgent(app());

    // Back A for 100 and lay A for 40: B wins, so the back loses 100 and the lay wins 40.
    await agent.post('/api/bets').send({ marketId: mw._id.toString(), selectionId: a.id, odds: a.odds, stake: 100_00, idempotencyKey: randomUUID() }).expect(201);
    await agent.post('/api/bets').send({ marketId: mw._id.toString(), selectionId: a.id, odds: layOdds(mw, a), stake: 40_00, side: 'LAY', idempotencyKey: randomUUID() }).expect(201);
    await manualSettle(SYSTEM_ACTOR, mw._id.toString(), { winningSelectionIds: [b.id], reason: 'B won' });

    const res = (await agent.get('/api/bets/pnl').expect(200)).body;
    expect(res.data).toEqual([
      expect.objectContaining({ matchId: match._id.toString(), matchTitle: match.title, pnl: -60_00, bets: 2, markets: [expect.objectContaining({ marketName: 'Match Winner', pnl: -60_00, bets: 2 })] }),
    ]);
    expect(res.meta.from).toBeTruthy();

    // A window before the bets were settled is empty.
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const empty = (await agent.get(`/api/bets/pnl?from=${old}&to=${new Date(Date.now() - 86_400_000).toISOString()}`).expect(200)).body.data;
    expect(empty).toEqual([]);
  });

  it('refuses a window that ends before it starts', async () => {
    const { agent } = await registerAgent(app());
    await agent.get(`/api/bets/pnl?from=${new Date().toISOString()}&to=${new Date(Date.now() - 86_400_000).toISOString()}`).expect(400);
  });
});
