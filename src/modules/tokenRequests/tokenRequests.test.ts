import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { STRONG_PASSWORD, createStaff, registerAgent, useTestApp } from '../../tests/helpers.js';
import { AuditLog } from '../audit/audit.model.js';
import { Bet } from '../bets/bet.model.js';
import { Notification } from '../notifications/notification.model.js';
import { User } from '../users/user.model.js';
import { LedgerEntry } from '../wallet/ledger.model.js';

const { app } = useTestApp();
const paymentProof = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const requestBody = (amount: number, note = '') => ({ amount, note, paymentProof });

async function adminAgent() {
  const staff = await createStaff('admin');
  const agent = request.agent(app());
  await agent.post('/api/admin/auth/login').send({ email: staff.email, password: STRONG_PASSWORD }).expect(200);
  return { agent, ...staff };
}

const available = async (agent: request.Agent): Promise<number> => (await agent.get('/api/wallet').expect(200)).body.data.available as number;

describe('token requests', () => {
  it('credits the tokens through the ledger when approved, once', async () => {
    const { agent, userId } = await registerAgent(app());
    const admin = await adminAgent();
    const before = await available(agent);

    const created = (await agent.post('/api/token-requests').send(requestBody(500_00, 'Ran out after the final')).expect(201)).body.data;
    expect(created).toMatchObject({ amount: 500_00, status: 'PENDING', note: 'Ran out after the final' });

    const queue = (await admin.agent.get('/api/admin/token-requests?status=PENDING').expect(200)).body.data;
    const row = queue.find((r: { id: string }) => r.id === created.id);
    expect(row).toMatchObject({ userId, available: before, user: { name: 'Test User' } });
    expect((await admin.agent.get('/api/admin/overview').expect(200)).body.data.pendingTokenRequests).toBeGreaterThanOrEqual(1);

    const approved = (await admin.agent.post(`/api/admin/token-requests/${created.id}/approve`).send({ note: 'Enjoy' }).expect(200)).body.data;
    expect(approved).toMatchObject({ status: 'APPROVED', reason: 'Enjoy', decidedBy: { id: admin.userId } });
    expect(await available(agent)).toBe(before + 500_00);

    const ledger = await LedgerEntry.find({ idempotencyKey: `token-request:${created.id}` }).lean();
    expect(ledger.map((e) => e.type)).toEqual(['ADMIN_CREDIT', 'ADMIN_CREDIT']);
    expect(await AuditLog.exists({ action: 'token_request.approve', targetId: userId })).toBeTruthy();
    expect(await Notification.exists({ userId, type: 'TOKEN_REQUEST', title: 'Tokens added' })).toBeTruthy();

    // A second click (or a second admin) can't pay it twice.
    const again = await admin.agent.post(`/api/admin/token-requests/${created.id}/approve`).send({}).expect(422);
    expect(again.body.error.code).toBe('INVALID_STATE');
    expect(await available(agent)).toBe(before + 500_00);
  });

  it('shows the player why a request was declined, and pays nothing', async () => {
    const { agent, userId } = await registerAgent(app());
    const admin = await adminAgent();
    const before = await available(agent);
    const { id } = (await agent.post('/api/token-requests').send(requestBody(1_000_00)).expect(201)).body.data;

    await admin.agent.post(`/api/admin/token-requests/${id}/reject`).send({ reason: 'no' }).expect(400);
    await admin.agent.post(`/api/admin/token-requests/${id}/reject`).send({ reason: 'You still have plenty of tokens' }).expect(200);

    const mine = (await agent.get('/api/token-requests').expect(200)).body.data;
    expect(mine[0]).toMatchObject({ id, status: 'REJECTED', reason: 'You still have plenty of tokens' });
    expect(await available(agent)).toBe(before);
    const note = await Notification.findOne({ userId, type: 'TOKEN_REQUEST' }).lean();
    expect(note?.body).toContain('You still have plenty of tokens');
  });

  it('allows one open request at a time, which the player can cancel', async () => {
    const { agent } = await registerAgent(app());
    const { id } = (await agent.post('/api/token-requests').send(requestBody(100_00)).expect(201)).body.data;
    const second = await agent.post('/api/token-requests').send(requestBody(200_00)).expect(409);
    expect(second.body.error.code).toBe('CONFLICT');

    await agent.post(`/api/token-requests/${id}/cancel`).set('X-Requested-With', 'fetch').expect(200);
    await agent.post('/api/token-requests').send(requestBody(200_00)).expect(201);
  });

  it('takes whole tokens inside the limits only', async () => {
    const { agent } = await registerAgent(app());
    await agent.post('/api/token-requests').send(requestBody(5_00)).expect(400);
    await agent.post('/api/token-requests').send(requestBody(100_50)).expect(400);
    await agent.post('/api/token-requests').send(requestBody(200_000_00)).expect(400);
  });

  it("can't be seen or answered by another player", async () => {
    const owner = await registerAgent(app());
    const other = await registerAgent(app());
    const { id } = (await owner.agent.post('/api/token-requests').send(requestBody(100_00)).expect(201)).body.data;
    await other.agent.post(`/api/token-requests/${id}/cancel`).set('X-Requested-With', 'fetch').expect(404);
    expect([401, 403]).toContain((await other.agent.post(`/api/admin/token-requests/${id}/approve`).send({})).status);
    expect((await other.agent.get('/api/token-requests').expect(200)).body.data).toEqual([]);
  });

  it('is paused during a cool-off', async () => {
    const { agent, userId } = await registerAgent(app());
    await User.updateOne({ _id: userId }, { $set: { 'responsiblePlay.cooldownUntil': new Date(Date.now() + 3600_000) } });
    const res = await agent.post('/api/token-requests').send(requestBody(100_00)).expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_IN_COOLDOWN');
  });
});

describe('support WhatsApp number', () => {
  it('is set by an admin as bare digits and shown on the public status', async () => {
    const admin = await adminAgent();
    await admin.agent.patch('/api/admin/settings').send({ supportWhatsapp: '12345', reason: 'Set the help line' }).expect(400);
    const saved = (await admin.agent.patch('/api/admin/settings').send({ supportWhatsapp: '+91 98765-43210', reason: 'Set the help line' }).expect(200)).body.data;
    expect(saved.supportWhatsapp).toBe('919876543210');
    expect((await request(app()).get('/api/status').expect(200)).body.data.supportWhatsapp).toBe('919876543210');

    await admin.agent.patch('/api/admin/settings').send({ supportWhatsapp: '', reason: 'Turn the help line off' }).expect(200);
    expect((await request(app()).get('/api/status').expect(200)).body.data.supportWhatsapp).toBe('');
  });
});

describe('admin bets by bucket', () => {
  it('splits a player\'s bets into open and settled', async () => {
    const { userId } = await registerAgent(app());
    const admin = await adminAgent();
    const uid = (await User.findById(userId).lean())!._id;
    const leg = { matchId: uid, marketId: uid, selectionId: 's1', marketType: 'MATCH_WINNER', marketName: 'M', selectionName: 'S', matchTitle: 'T', odds: 200, requestedOdds: 200, marketVersion: 1, inPlay: false };
    const base = { userId: uid, kind: 'SINGLE', odds: 200, stake: 100_00, potentialReturn: 200_00, placedAt: new Date(), legs: [leg] };
    await Bet.create([
      { ...base, status: 'ACCEPTED', idempotencyKey: randomUUID() },
      { ...base, status: 'WON', payout: 200_00, settledAt: new Date(), idempotencyKey: randomUUID() },
      { ...base, status: 'LOST', payout: 0, settledAt: new Date(), idempotencyKey: randomUUID() },
    ]);
    const open = (await admin.agent.get(`/api/admin/bets?userId=${userId}&bucket=open`).expect(200)).body.data;
    const settled = (await admin.agent.get(`/api/admin/bets?userId=${userId}&bucket=settled`).expect(200)).body.data;
    expect(open.map((b: { status: string }) => b.status)).toEqual(['ACCEPTED']);
    expect(settled.map((b: { status: string }) => b.status).sort()).toEqual(['LOST', 'WON']);
  });
});
