import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { STRONG_PASSWORD, createStaff, uniqueEmail, useTestApp } from '../../tests/helpers.js';
import { AuditLog } from '../audit/audit.model.js';
import { getSettings } from '../settings/settings.service.js';
import { User } from '../users/user.model.js';
import { Wallet } from '../wallet/wallet.model.js';

const { app } = useTestApp();

async function staffAgent(role: 'admin' | 'superadmin' = 'admin') {
  const staff = await createStaff(role);
  const agent = request.agent(app());
  await agent.post('/api/admin/auth/login').send({ email: staff.email, password: STRONG_PASSWORD }).expect(200);
  return { agent, ...staff };
}

const NEW_PASSWORD = 'Fresh$tart2026';

describe('admin creates a user', () => {
  it('opens a player account that can sign in, with a wallet and the welcome bonus', async () => {
    const { agent, userId: adminId } = await staffAgent();
    const email = uniqueEmail('made');
    const res = await agent.post('/api/admin/users').send({ name: 'Made By Admin', email: email.toUpperCase(), password: NEW_PASSWORD }).expect(201);
    const detail = res.body.data;
    expect(detail.user).toMatchObject({ name: 'Made By Admin', email, role: 'user', emailVerified: true });
    expect(detail.wallet.available).toBe((await getSettings()).welcomeBonus);
    expect(await AuditLog.exists({ action: 'user.create', targetId: detail.user.id, actorId: adminId })).toBeTruthy();

    // The player signs in with what the admin set.
    await request(app()).post('/api/auth/login').send({ email, password: NEW_PASSWORD }).expect(200);
  });

  it('refuses a taken email, a weak password and a missing name', async () => {
    const { agent } = await staffAgent();
    const email = uniqueEmail('dupe');
    await agent.post('/api/admin/users').send({ name: 'First', email, password: NEW_PASSWORD, reference: 'Referral' }).expect(201);
    const dupe = await agent.post('/api/admin/users').send({ name: 'Second', email, password: NEW_PASSWORD, reference: 'Referral' }).expect(409);
    expect(dupe.body.error.code).toBe('EMAIL_TAKEN');
    await agent.post('/api/admin/users').send({ name: 'Weak', email: uniqueEmail('weak'), password: 'short' }).expect(400);
    await agent.post('/api/admin/users').send({ name: '', email: uniqueEmail('noname'), password: NEW_PASSWORD }).expect(400);
  });

  it('lets only a superadmin create an admin, who gets no wallet', async () => {
    const admin = await staffAgent('admin');
    await admin.agent.post('/api/admin/users').send({ name: 'New Admin', email: uniqueEmail('na'), password: NEW_PASSWORD, role: 'admin', reference: 'Referral' }).expect(403);

    const superadmin = await staffAgent('superadmin');
    const email = uniqueEmail('na');
    const res = await superadmin.agent.post('/api/admin/users').send({ name: 'New Admin', email, password: NEW_PASSWORD, role: 'admin', reference: 'Referral' }).expect(201);
    expect(res.body.data.user.role).toBe('admin');
    expect(res.body.data.wallet).toBeNull();
    expect(await Wallet.exists({ userId: (await User.findOne({ email }).lean())!._id })).toBeNull();
    await request(app()).post('/api/admin/auth/login').send({ email, password: NEW_PASSWORD }).expect(200);
  });

  it("isn't open to players", async () => {
    const player = request.agent(app());
    await player.post('/api/auth/register').send({ name: 'Player', email: uniqueEmail('p'), password: STRONG_PASSWORD, acceptTerms: true }).expect(201);
    const res = await player.post('/api/admin/users').send({ name: 'Sneaky', email: uniqueEmail('s'), password: NEW_PASSWORD });
    expect([401, 403]).toContain(res.status);
  });
});
