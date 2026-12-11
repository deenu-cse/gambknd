import { Types } from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { publish } from '../../realtime/bus.js';
import { AppError } from '../../utils/errors.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { notify, tokens } from '../notifications/notifications.service.js';
import { User } from '../users/user.model.js';
import { availableAccount } from '../wallet/accounts.js';
import { notifyWalletChanged, transferInSession } from '../wallet/ledger.service.js';
import { Wallet } from '../wallet/wallet.model.js';
import { Withdrawal, type IWithdrawal, type WithdrawalStatus } from './withdrawal.model.js';
import type { AdminWithdrawalsQuery, CreateWithdrawalBody } from './withdrawals.schema.js';

export interface WithdrawalView {
  id: string;
  amount: number;
  payoutMethod: IWithdrawal['payoutMethod'];
  payoutDetails: string;
  note: string;
  status: WithdrawalStatus;
  reason: string | null;
  payoutReference: string | null;
  txnId: string;
  payoutTxnId: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

export interface AdminWithdrawalView extends WithdrawalView {
  userId: string;
  user: { name: string; email: string } | null;
  available: number | null;
  decidedBy: { id: string; name: string } | null;
}

const PENDING_EXISTS = 'You already have a withdrawal waiting for review.';

export function toWithdrawalView(request: IWithdrawal): WithdrawalView {
  return {
    id: request._id.toString(),
    amount: request.amount,
    payoutMethod: request.payoutMethod,
    payoutDetails: request.payoutDetails,
    note: request.note,
    status: request.status,
    reason: request.reason,
    payoutReference: request.payoutReference,
    txnId: request.txnId,
    payoutTxnId: request.payoutTxnId,
    createdAt: request.createdAt,
    decidedAt: request.decidedAt,
  };
}

async function toAdminViews(rows: IWithdrawal[]): Promise<AdminWithdrawalView[]> {
  const ids = [...new Set(rows.flatMap((row) => [row.userId.toString(), ...(row.decidedBy ? [row.decidedBy.toString()] : [])]))].map((id) => new Types.ObjectId(id));
  const [users, wallets] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('name email').lean(),
    Wallet.find({ userId: { $in: rows.map((row) => row.userId) } }).select('userId balance lockedBalance').lean(),
  ]);
  const userById = new Map(users.map((user) => [user._id.toString(), user]));
  const walletByUser = new Map(wallets.map((wallet) => [wallet.userId.toString(), wallet]));
  return rows.map((row) => {
    const user = userById.get(row.userId.toString());
    const wallet = walletByUser.get(row.userId.toString());
    const decider = row.decidedBy ? userById.get(row.decidedBy.toString()) : undefined;
    return {
      ...toWithdrawalView(row),
      userId: row.userId.toString(),
      user: user ? { name: user.name, email: user.email } : null,
      available: wallet ? wallet.balance - wallet.lockedBalance : null,
      decidedBy: row.decidedBy ? { id: row.decidedBy.toString(), name: decider?.name ?? 'Staff' } : null,
    };
  });
}

async function adminView(row: IWithdrawal): Promise<AdminWithdrawalView> {
  return (await toAdminViews([row]))[0]!;
}

const announce = (event: 'created' | 'approved' | 'rejected' | 'cancelled', row: IWithdrawal) =>
  publish('admin.withdrawal', { event, id: row._id.toString(), userId: row.userId.toString() });

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
}

export async function createWithdrawal(userId: string, input: CreateWithdrawalBody): Promise<WithdrawalView> {
  if (!(await User.exists({ _id: userId }))) throw AppError.notFound('User');
  const id = new Types.ObjectId();
  let request: IWithdrawal;
  let transfer: Awaited<ReturnType<typeof transferInSession>>;
  try {
    ({ request, transfer } = await withTransaction(async (session) => {
      const [created] = await Withdrawal.create([{
        _id: id,
        userId: new Types.ObjectId(userId),
        amount: input.amount,
        payoutMethod: input.payoutMethod,
        payoutDetails: input.payoutDetails,
        note: input.note,
        txnId: `withdrawal:${id.toString()}:reserve`,
      }], { session });
      if (!created) throw new Error('Withdrawal request was not created');
      const posting = await transferInSession({
        from: availableAccount(userId),
        to: 'withdrawal_clearing',
        amount: input.amount,
        type: 'WITHDRAWAL_REQUEST',
        idempotencyKey: `withdrawal:${id.toString()}:reserve`,
        ref: { type: 'withdrawal', id: id.toString() },
        meta: { payoutMethod: input.payoutMethod },
      }, session);
      await Withdrawal.updateOne({ _id: id }, { $set: { txnId: posting.txnId } }, { session });
      created.set('txnId', posting.txnId);
      return { request: created.toObject(), transfer: posting };
    }));
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError('CONFLICT', PENDING_EXISTS);
    throw error;
  }
  await notifyWalletChanged(transfer.affectedUserIds, 'WITHDRAWAL_REQUEST');
  await announce('created', request);
  return toWithdrawalView(request);
}

export async function listMyWithdrawals(userId: string): Promise<WithdrawalView[]> {
  const rows = await Withdrawal.find({ userId: new Types.ObjectId(userId) }).sort({ _id: -1 }).limit(20).lean();
  return rows.map(toWithdrawalView);
}

export async function cancelMyWithdrawal(userId: string, id: string): Promise<WithdrawalView> {
  if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Withdrawal');
  const result = await withTransaction(async (session) => {
    const existing = await Withdrawal.findById(id).session(session).lean();
    if (!existing || existing.userId.toString() !== userId) throw AppError.notFound('Withdrawal');
    if (existing.status !== 'PENDING') throw new AppError('INVALID_STATE', 'This withdrawal was already answered');
    const request = await Withdrawal.findOneAndUpdate(
      { _id: existing._id, status: 'PENDING' },
      { $set: { status: 'CANCELLED', decidedAt: new Date() } },
      { new: true, lean: true, session },
    );
    if (!request) throw new AppError('CONFLICT', 'Someone already answered this withdrawal');
    const transfer = await transferInSession({
      from: 'withdrawal_clearing',
      to: availableAccount(userId),
      amount: existing.amount,
      type: 'WITHDRAWAL_REFUND',
      idempotencyKey: `withdrawal:${id}:refund`,
      ref: { type: 'withdrawal', id },
      meta: { reason: 'Cancelled by player' },
    }, session);
    await Withdrawal.updateOne({ _id: existing._id }, { $set: { refundTxnId: transfer.txnId } }, { session });
    return { request, transfer };
  });
  await notifyWalletChanged(result.transfer.affectedUserIds, 'WITHDRAWAL_CANCELLED');
  await announce('cancelled', result.request);
  return toWithdrawalView(result.request);
}

export async function adminListWithdrawals(query: AdminWithdrawalsQuery): Promise<{ items: AdminWithdrawalView[]; nextCursor: string | null }> {
  const filter: Record<string, unknown> = {};
  if (query.status) filter.status = query.status;
  if (query.userId) filter.userId = new Types.ObjectId(query.userId);
  if (query.cursor) filter._id = query.status === 'PENDING' ? { $gt: new Types.ObjectId(query.cursor) } : { $lt: new Types.ObjectId(query.cursor) };
  const oldestFirst = query.status === 'PENDING';
  const rows = await Withdrawal.find(filter).sort({ _id: oldestFirst ? 1 : -1 }).limit(query.limit + 1).lean();
  const page = rows.slice(0, query.limit);
  return {
    items: await toAdminViews(page),
    nextCursor: rows.length > query.limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

export function countPendingWithdrawals(): Promise<number> {
  return Withdrawal.countDocuments({ status: 'PENDING' });
}

async function pendingRequest(id: string): Promise<IWithdrawal> {
  if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Withdrawal');
  const request = await Withdrawal.findById(id).lean();
  if (!request) throw AppError.notFound('Withdrawal');
  if (request.status !== 'PENDING') throw new AppError('INVALID_STATE', `This withdrawal was already ${request.status.toLowerCase()}`);
  return request;
}

export async function approveWithdrawal(actor: AuditActor & { id: string }, id: string, reason: string, payoutReference?: string): Promise<AdminWithdrawalView> {
  const pending = await pendingRequest(id);
  const userId = pending.userId.toString();
  const request = await withTransaction(async (session) => {
    const decided = await Withdrawal.findOneAndUpdate(
      { _id: pending._id, status: 'PENDING' },
      { $set: { status: 'APPROVED', decidedBy: new Types.ObjectId(actor.id), decidedAt: new Date(), reason, payoutReference: payoutReference || null } },
      { new: true, lean: true, session },
    );
    if (!decided) throw new AppError('CONFLICT', 'Someone already answered this withdrawal');
    const payout = await transferInSession({
      from: 'withdrawal_clearing',
      to: 'payout_outflow',
      amount: pending.amount,
      type: 'WITHDRAWAL_PAID',
      idempotencyKey: `withdrawal:${id}:paid`,
      ref: { type: 'withdrawal', id },
      meta: { payoutReference: payoutReference || null, reason, actorId: actor.id },
    }, session);
    await Withdrawal.updateOne({ _id: pending._id }, { $set: { payoutTxnId: payout.txnId } }, { session });
    await recordAudit(actor, {
      action: 'withdrawal.approve',
      targetType: 'user',
      targetId: userId,
      reason,
      after: { withdrawalId: id, amount: pending.amount, payoutReference: payoutReference || null, payoutTxnId: payout.txnId },
    }, session);
    return { ...decided, payoutTxnId: payout.txnId };
  });
  await notify({
    userId,
    type: 'WITHDRAWAL',
    title: 'Withdrawal approved',
    body: `Your withdrawal for ${tokens(pending.amount)} tokens was approved.`,
    data: { withdrawalId: id, ...(payoutReference ? { payoutReference } : {}) },
    dedupeKey: `withdrawal:${id}`,
  });
  await announce('approved', request);
  return adminView(request);
}

export async function rejectWithdrawal(actor: AuditActor & { id: string }, id: string, reason: string): Promise<AdminWithdrawalView> {
  const pending = await pendingRequest(id);
  const userId = pending.userId.toString();
  const { request, transfer } = await withTransaction(async (session) => {
    const decided = await Withdrawal.findOneAndUpdate(
      { _id: pending._id, status: 'PENDING' },
      { $set: { status: 'REJECTED', decidedBy: new Types.ObjectId(actor.id), decidedAt: new Date(), reason } },
      { new: true, lean: true, session },
    );
    if (!decided) throw new AppError('CONFLICT', 'Someone already answered this withdrawal');
    const refund = await transferInSession({
      from: 'withdrawal_clearing',
      to: availableAccount(userId),
      amount: pending.amount,
      type: 'WITHDRAWAL_REFUND',
      idempotencyKey: `withdrawal:${id}:refund`,
      ref: { type: 'withdrawal', id },
      meta: { reason, actorId: actor.id },
    }, session);
    await Withdrawal.updateOne({ _id: pending._id }, { $set: { refundTxnId: refund.txnId } }, { session });
    await recordAudit(actor, {
      action: 'withdrawal.reject',
      targetType: 'user',
      targetId: userId,
      reason,
      after: { withdrawalId: id, amount: pending.amount, refundTxnId: refund.txnId },
    }, session);
    return { request: { ...decided, refundTxnId: refund.txnId }, transfer: refund };
  });
  await notifyWalletChanged(transfer.affectedUserIds, 'WITHDRAWAL_REJECTED');
  await notify({
    userId,
    type: 'WITHDRAWAL',
    title: 'Withdrawal declined',
    body: `Your withdrawal for ${tokens(pending.amount)} tokens was declined. The tokens are back in your wallet.`,
    data: { withdrawalId: id },
    dedupeKey: `withdrawal:${id}`,
  });
  await announce('rejected', request);
  return adminView(request);
}
