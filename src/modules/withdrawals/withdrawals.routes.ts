import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { createLimiter, userKey } from '../../middleware/rateLimit.js';
import { validateBody } from '../../middleware/validate.js';
import * as controller from './withdrawals.controller.js';
import { createWithdrawalSchema } from './withdrawals.schema.js';

export function createWithdrawalsRouter(): Router {
  const router = Router();
  router.use(requireAuth('user'));
  router.get('/', controller.listMine);
  router.post('/', createLimiter({ name: 'withdrawals', windowMs: 60_000, limit: 5, key: userKey }), validateBody(createWithdrawalSchema), controller.create);
  router.post('/:id/cancel', controller.cancelMine);
  return router;
}
