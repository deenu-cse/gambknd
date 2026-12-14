import { Router } from 'express';
import { requireAuth } from '../../middleware/auth.js';
import { createLimiter, userKey } from '../../middleware/rateLimit.js';
import { validateBody } from '../../middleware/validate.js';
import * as c from './users.controller.js';
import {
  changePasswordSchema,
  responsiblePlaySchema,
  selfExcludeSchema,
  takeBreakSchema,
  updatePreferencesSchema,
  updateProfileSchema,
  whatsappPrefsSchema,
} from './users.schema.js';
import { whatsappStartSchema, whatsappVerifySchema } from '../auth/auth.schema.js';

export function createUsersRouter(): Router {
  const r = Router();
  r.use(requireAuth('user'));
  const sensitive = createLimiter({ name: 'users:sensitive', windowMs: 15 * 60_000, limit: 10, key: userKey });

  r.get('/me', c.getMe);
  r.patch('/me', validateBody(updateProfileSchema), c.patchMe);
  r.patch('/me/preferences', validateBody(updatePreferencesSchema), c.patchPreferences);
  r.put('/me/responsible-play', validateBody(responsiblePlaySchema), c.putResponsiblePlay);
  r.post('/me/break', validateBody(takeBreakSchema), c.postBreak);
  r.post('/me/self-exclude', validateBody(selfExcludeSchema), c.postSelfExclude);
  r.post('/me/password', sensitive, validateBody(changePasswordSchema), c.postPassword);
  r.post('/me/whatsapp/start', createLimiter({ name: 'users:whatsapp-otp', windowMs: 15 * 60_000, limit: 10, key: userKey }), validateBody(whatsappStartSchema), c.postWhatsAppStart);
  r.post('/me/whatsapp/verify', sensitive, validateBody(whatsappVerifySchema), c.postWhatsAppVerify);
  r.patch('/me/whatsapp', validateBody(whatsappPrefsSchema), c.patchWhatsApp);
  r.delete('/me/whatsapp', c.deleteWhatsApp);
  r.get('/me/sessions', c.getSessions);
  r.delete('/me/sessions/:id', c.deleteSession);
  return r;
}
