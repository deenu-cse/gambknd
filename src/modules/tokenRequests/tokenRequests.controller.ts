import type { Request, Response } from 'express';
import { authOf } from '../../middleware/auth.js';
import { parseOrThrow } from '../../middleware/validate.js';
import { sendCreated, sendOk } from '../../utils/http.js';
import { adminTokenRequestsQuery, type CreateTokenRequestBody } from './tokenRequests.schema.js';
import {
  adminListTokenRequests,
  approveTokenRequest,
  cancelMyTokenRequest,
  createTokenRequest,
  getPaymentQr,
  getTokenRequestPaymentProof,
  listMyTokenRequests,
  rejectTokenRequest,
} from './tokenRequests.service.js';

const actorOf = (req: Request) => {
  const a = authOf(req);
  return { id: a.userId, role: a.role, ip: req.ip ?? null };
};

export async function create(req: Request, res: Response): Promise<void> {
  sendCreated(res, await createTokenRequest(authOf(req).userId, req.body as CreateTokenRequestBody));
}

export async function listMine(req: Request, res: Response): Promise<void> {
  sendOk(res, await listMyTokenRequests(authOf(req).userId));
}

export async function paymentQr(_req: Request, res: Response): Promise<void> {
  sendOk(res, await getPaymentQr());
}

export async function cancelMine(req: Request, res: Response): Promise<void> {
  sendOk(res, await cancelMyTokenRequest(authOf(req).userId, String(req.params.id)));
}

export async function adminList(req: Request, res: Response): Promise<void> {
  const q = parseOrThrow(adminTokenRequestsQuery, req.query);
  const page = await adminListTokenRequests(q);
  sendOk(res, page.items, { nextCursor: page.nextCursor, pageSize: q.limit });
}

export async function adminPaymentProof(req: Request, res: Response): Promise<void> {
  sendOk(res, await getTokenRequestPaymentProof(String(req.params.id)));
}

export async function approve(req: Request, res: Response): Promise<void> {
  sendOk(res, await approveTokenRequest(actorOf(req), String(req.params.id), (req.body as { note?: string }).note));
}

export async function reject(req: Request, res: Response): Promise<void> {
  sendOk(res, await rejectTokenRequest(actorOf(req), String(req.params.id), (req.body as { reason: string }).reason));
}
