import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { createLimiter, userKey } from '../../middleware/rateLimit.js';
import { validateBody } from '../../middleware/validate.js';
import * as c from './tokenRequests.controller.js';
import { createTokenRequestSchema } from './tokenRequests.schema.js';

/** /api/token-requests: a player's own requests for more play tokens. */
export function createTokenRequestsRouter(): Router {
  const r = Router();
  r.use(requireAuth('user'));
  r.get('/payment-qr', c.paymentQr);
  r.get('/', c.listMine);
  r.post('/', createLimiter({ name: 'token-requests', windowMs: 60_000, limit: 5, key: userKey }), validateBody(createTokenRequestSchema), c.create);
  r.post('/:id/cancel', c.cancelMine);
  return r;
}
