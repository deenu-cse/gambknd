import type { Request, Response } from 'express';
import { authOf } from '../../middleware/auth.js';
import { parseOrThrow } from '../../middleware/validate.js';
import { sendCreated, sendOk } from '../../utils/http.js';
import type { CreateWithdrawalBody, DecideWithdrawalBody } from './withdrawals.schema.js';
import { adminWithdrawalsQuerySchema } from './withdrawals.schema.js';
import { adminListWithdrawals, approveWithdrawal, cancelMyWithdrawal, countPendingWithdrawals, createWithdrawal, listMyWithdrawals, rejectWithdrawal } from './withdrawals.service.js';

const actorOf = (req: Request) => {
  const actor = authOf(req);
  return { id: actor.userId, role: actor.role, ip: req.ip ?? null };
};

export async function create(req: Request, res: Response): Promise<void> {
  sendCreated(res, await createWithdrawal(authOf(req).userId, req.body as CreateWithdrawalBody));
}

export async function listMine(req: Request, res: Response): Promise<void> {
  sendOk(res, await listMyWithdrawals(authOf(req).userId));
}

export async function cancelMine(req: Request, res: Response): Promise<void> {
  sendOk(res, await cancelMyWithdrawal(authOf(req).userId, String(req.params.id)));
}

export async function adminList(req: Request, res: Response): Promise<void> {
  const query = parseOrThrow(adminWithdrawalsQuerySchema, req.query);
  const page = await adminListWithdrawals(query);
  sendOk(res, page.items, { nextCursor: page.nextCursor, pageSize: query.limit });
}

export async function adminPendingCount(_req: Request, res: Response): Promise<void> {
  sendOk(res, { count: await countPendingWithdrawals() });
}

export async function approve(req: Request, res: Response): Promise<void> {
  const body = req.body as DecideWithdrawalBody;
  sendOk(res, await approveWithdrawal(actorOf(req), String(req.params.id), body.reason, body.payoutReference));
}

export async function reject(req: Request, res: Response): Promise<void> {
  const body = req.body as DecideWithdrawalBody;
  sendOk(res, await rejectWithdrawal(actorOf(req), String(req.params.id), body.reason));
}
