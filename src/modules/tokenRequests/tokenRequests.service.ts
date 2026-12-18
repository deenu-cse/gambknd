import { Types } from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { publish } from '../../realtime/bus.js';
import { AppError } from '../../utils/errors.js';
import { decodeImageDataUrl } from '../../utils/imageData.js';
import { recordAudit, type AuditActor } from '../audit/audit.service.js';
import { notify, tokens } from '../notifications/notifications.service.js';
import { getPaymentQrImage, getSettings } from '../settings/settings.service.js';
import { playBlock } from '../users/responsiblePlay.js';
import { User } from '../users/user.model.js';
import { availableAccount } from '../wallet/accounts.js';
import { notifyWalletChanged, transferInSession } from '../wallet/ledger.service.js';
import { Wallet } from '../wallet/wallet.model.js';
import { TokenRequest, type ITokenRequest, type TokenRequestStatus } from './tokenRequest.model.js';
import type { AdminTokenRequestsQuery, CreateTokenRequestBody } from './tokenRequests.schema.js';

export interface TokenRequestView {
  id: string;
  amount: number;
  note: string;
  paymentMethod: 'QR' | 'UPI' | 'BANK';
  utr: string | null;
  status: TokenRequestStatus;
  reason: string | null;
  createdAt: Date;
  decidedAt: Date | null;
  hasPaymentProof: boolean;
}

export interface AdminTokenRequestView extends TokenRequestView {
  userId: string;
  user: { name: string; email: string } | null;
  /** The player's spendable balance right now, so the team can see who actually ran out. */
  available: number | null;
  decidedBy: { id: string; name: string } | null;
}

type TokenRequestRow = Omit<ITokenRequest, 'paymentProof'>;

export function toTokenRequestView(r: Pick<ITokenRequest, '_id' | 'amount' | 'note' | 'paymentMethod' | 'utr' | 'status' | 'reason' | 'createdAt' | 'decidedAt' | 'paymentProofUploadedAt'>): TokenRequestView {
  return { id: r._id.toString(), amount: r.amount, note: r.note, paymentMethod: r.paymentMethod ?? 'QR', utr: r.utr ?? null, status: r.status, reason: r.reason, createdAt: r.createdAt, decidedAt: r.decidedAt, hasPaymentProof: Boolean(r.paymentProofUploadedAt) };
}

const PENDING_EXISTS = 'You already have a request waiting. Wait for the team to answer it, or cancel it first.';

async function toAdminViews(rows: TokenRequestRow[]): Promise<AdminTokenRequestView[]> {
  const userIds = [...new Set(rows.flatMap((r) => [r.userId.toString(), ...(r.decidedBy ? [r.decidedBy.toString()] : [])]))].map((id) => new Types.ObjectId(id));
  const [users, wallets] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select('name email').lean(),
    Wallet.find({ userId: { $in: rows.map((r) => r.userId) } }).select('userId balance lockedBalance').lean(),
  ]);
  const userById = new Map(users.map((u) => [u._id.toString(), u]));
  const walletByUser = new Map(wallets.map((w) => [w.userId.toString(), w]));
  return rows.map((r) => {
    const u = userById.get(r.userId.toString());
    const w = walletByUser.get(r.userId.toString());
    const by = r.decidedBy ? userById.get(r.decidedBy.toString()) : undefined;
    return {
      ...toTokenRequestView(r),
      userId: r.userId.toString(),
      user: u ? { name: u.name, email: u.email } : null,
      available: w ? w.balance - w.lockedBalance : null,
      decidedBy: r.decidedBy ? { id: r.decidedBy.toString(), name: by?.name ?? 'Staff' } : null,
    };
  });
}

async function adminView(r: TokenRequestRow): Promise<AdminTokenRequestView> {
  return (await toAdminViews([r]))[0]!;
}

const announce = (event: 'created' | 'approved' | 'rejected' | 'cancelled', r: TokenRequestRow) =>
  publish('admin.token_request', { event, id: r._id.toString(), userId: r.userId.toString() });

/** A player asks for more play tokens. One open request at a time; blocked while betting is blocked. */
export async function createTokenRequest(userId: string, input: CreateTokenRequestBody): Promise<TokenRequestView> {
  const user = await User.findById(userId).select('status responsiblePlay').lean();
  if (!user) throw AppError.notFound('User');
  const block = playBlock(user.status, user.responsiblePlay);
  if (block) throw new AppError(block.code, 'Token requests are paused on this account', { until: block.until });
  const uid = new Types.ObjectId(userId);
  if (await TokenRequest.exists({ userId: uid, status: 'PENDING' })) throw new AppError('CONFLICT', PENDING_EXISTS);
  const proof = decodeImageDataUrl(input.paymentProof);
  if (!proof) throw new AppError('VALIDATION_ERROR', 'Upload a valid payment screenshot');
  const utrNormalized = input.utr.replace(/[^A-Z0-9]/g, '');
  if (await TokenRequest.exists({ utrNormalized })) throw new AppError('CONFLICT', 'This UTR or payment reference has already been used');
  let doc: ITokenRequest;
  try {
    doc = (await TokenRequest.create({
      userId: uid,
      amount: input.amount,
      note: input.note,
      paymentMethod: input.paymentMethod,
      utr: input.utr,
      utrNormalized,
      paymentProof: proof.buffer,
      paymentProofMimeType: proof.mimeType,
      paymentProofUploadedAt: new Date(),
    })).toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      if ((err as { keyPattern?: Record<string, unknown> }).keyPattern?.utrNormalized) throw new AppError('CONFLICT', 'This UTR or payment reference has already been used');
      throw new AppError('CONFLICT', PENDING_EXISTS);
    }
    throw err;
  }
  await announce('created', doc);
  return toTokenRequestView(doc);
}

export async function listMyTokenRequests(userId: string, limit = 10): Promise<TokenRequestView[]> {
  const rows = await TokenRequest.find({ userId: new Types.ObjectId(userId) }).select('-paymentProof').sort({ _id: -1 }).limit(limit).lean();
  return rows.map(toTokenRequestView);
}

export async function getPaymentQr(): Promise<{ imageDataUrl: string | null; upiId: string; bankDetails: string }> {
  return getPaymentQrImage();
}

export async function getTokenRequestPaymentProof(id: string): Promise<{ imageDataUrl: string }> {
  if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Token request');
  const request = await TokenRequest.findById(id).select('+paymentProof');
  if (!request?.paymentProof || !request.paymentProofMimeType) throw AppError.notFound('Payment screenshot');
  return { imageDataUrl: `data:${request.paymentProofMimeType};base64,${request.paymentProof.toString('base64')}` };
}

async function loadPending(id: string): Promise<TokenRequestRow> {
  if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Token request');
  const r = await TokenRequest.findById(id).lean();
  if (!r) throw AppError.notFound('Token request');
  if (r.status !== 'PENDING') throw new AppError('INVALID_STATE', `This request was already ${r.status.toLowerCase()}`);
  return r;
}

export async function cancelMyTokenRequest(userId: string, id: string): Promise<TokenRequestView> {
  const r = await loadPending(id);
  if (r.userId.toString() !== userId) throw AppError.notFound('Token request');
  const updated = await TokenRequest.findOneAndUpdate({ _id: r._id, status: 'PENDING' }, { $set: { status: 'CANCELLED', decidedAt: new Date() } }, { new: true, lean: true });
  if (!updated) throw new AppError('INVALID_STATE', 'This request was already answered');
  await announce('cancelled', updated);
  return toTokenRequestView(updated);
}

export async function adminListTokenRequests(q: AdminTokenRequestsQuery): Promise<{ items: AdminTokenRequestView[]; nextCursor: string | null }> {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.userId) filter.userId = new Types.ObjectId(q.userId);
  if (q.cursor) filter._id = { $lt: new Types.ObjectId(q.cursor) };
  // Pending requests are worked oldest first, so nobody waits behind newer ones.
  const oldestFirst = q.status === 'PENDING' && !q.cursor;
  const rows = await TokenRequest.find(filter).select('-paymentProof').sort({ _id: oldestFirst ? 1 : -1 }).limit(q.limit + 1).lean();
  const page = rows.slice(0, q.limit);
  return { items: await toAdminViews(page), nextCursor: !oldestFirst && rows.length > q.limit ? (page.at(-1)?._id.toString() ?? null) : null };
}

export function countPendingTokenRequests(): Promise<number> {
  return TokenRequest.countDocuments({ status: 'PENDING' });
}

/** Credits the requested tokens through the ledger and closes the request, in one transaction. */
export async function approveTokenRequest(actor: AuditActor & { id: string }, id: string, note?: string): Promise<AdminTokenRequestView> {
  const r = await loadPending(id);
  if (!r.paymentProofUploadedAt) throw new AppError('INVALID_STATE', 'A payment screenshot is required before approving this request');
  const userId = r.userId.toString();
  if (actor.id === userId) throw new AppError('SELF_ACTION_FORBIDDEN', 'You cannot approve your own request');
  const { adminMaxAdjustment } = await getSettings();
  if (r.amount > adminMaxAdjustment) throw new AppError('STAKE_LIMIT', 'Amount exceeds the per-action admin limit', { max: adminMaxAdjustment });
  const reason = note?.trim() || null;

  const { request, transfer } = await withTransaction(async (session) => {
    const decided = await TokenRequest.findOneAndUpdate(
      { _id: r._id, status: 'PENDING' },
      { $set: { status: 'APPROVED', decidedBy: new Types.ObjectId(actor.id), decidedAt: new Date(), reason } },
      { new: true, lean: true, session },
    );
    if (!decided) throw new AppError('CONFLICT', 'Someone already answered this request');
    const t = await transferInSession(
      {
        from: 'admin_mint',
        to: availableAccount(userId),
        amount: r.amount,
        type: 'ADMIN_CREDIT',
        idempotencyKey: `token-request:${id}`,
        ref: { type: 'token_request', id },
        meta: { reason: reason ?? 'Token request approved', actorId: actor.id },
      },
      session,
    );
    await TokenRequest.updateOne({ _id: r._id }, { $set: { txnId: t.txnId } }, { session });
    await recordAudit(
      actor,
      { action: 'token_request.approve', targetType: 'user', targetId: userId, reason: reason ?? 'Token request approved', after: { requestId: id, amount: r.amount, txnId: t.txnId } },
      session,
    );
    return { request: { ...decided, txnId: t.txnId }, transfer: t };
  });

  await notifyWalletChanged(transfer.affectedUserIds, 'ADMIN_CREDIT');
  await notify({
    userId,
    type: 'TOKEN_REQUEST',
    title: 'Tokens added',
    body: `Your request for ${tokens(r.amount)} was approved.${reason ? ` ${reason}` : ''}`,
    data: { requestId: id, txnId: transfer.txnId },
    dedupeKey: `token-request:${id}`,
  });
  await announce('approved', request);
  return adminView(request);
}

/** Closes the request without paying it; the reason is shown to the player. */
export async function rejectTokenRequest(actor: AuditActor & { id: string }, id: string, reason: string): Promise<AdminTokenRequestView> {
  const r = await loadPending(id);
  const userId = r.userId.toString();
  if (actor.id === userId) throw new AppError('SELF_ACTION_FORBIDDEN', 'You cannot answer your own request');
  const decided = await withTransaction(async (session) => {
    const d = await TokenRequest.findOneAndUpdate(
      { _id: r._id, status: 'PENDING' },
      { $set: { status: 'REJECTED', decidedBy: new Types.ObjectId(actor.id), decidedAt: new Date(), reason } },
      { new: true, lean: true, session },
    );
    if (!d) throw new AppError('CONFLICT', 'Someone already answered this request');
    await recordAudit(actor, { action: 'token_request.reject', targetType: 'user', targetId: userId, reason, after: { requestId: id, amount: r.amount } }, session);
    return d;
  });
  await notify({
    userId,
    type: 'TOKEN_REQUEST',
    title: 'Token request declined',
    body: `Your request for ${tokens(r.amount)} was declined: ${reason}`,
    data: { requestId: id },
    dedupeKey: `token-request:${id}`,
  });
  await announce('rejected', decided);
  return adminView(decided);
}
