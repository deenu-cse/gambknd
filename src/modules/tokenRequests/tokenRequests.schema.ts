import { Types } from 'mongoose';
import { z } from 'zod';
import { TOKEN_PAYMENT_METHODS, TOKEN_REQUEST_STATUSES } from './tokenRequest.model.js';
import { imageDataUrlSchema } from '../../utils/imageData.js';

/** Minor units: 10 to 100,000 tokens per request. */
export const TOKEN_REQUEST_MIN = 10_00;
export const TOKEN_REQUEST_MAX = 100_000_00;

const objectId = z.string().refine((v) => Types.ObjectId.isValid(v), 'invalid id');

export const createTokenRequestSchema = z
  .object({
    amount: z
      .number()
      .int()
      .min(TOKEN_REQUEST_MIN, 'Ask for at least 10 tokens')
      .max(TOKEN_REQUEST_MAX, 'Ask for at most 100,000 tokens')
      .refine((v) => v % 100 === 0, 'Ask for whole tokens'),
    note: z.string().trim().max(300).default(''),
    paymentMethod: z.enum(TOKEN_PAYMENT_METHODS),
    utr: z.string().trim().transform((v) => v.replace(/\s/g, '').toUpperCase()).pipe(z.string().regex(/^[A-Z0-9/-]{6,40}$/, 'Enter a valid UTR or payment reference')),
    paymentProof: imageDataUrlSchema,
  })
  .strict();

export const adminTokenRequestsQuery = z
  .object({
    status: z.enum(TOKEN_REQUEST_STATUSES).optional(),
    userId: objectId.optional(),
    cursor: objectId.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const approveTokenRequestSchema = z.object({ note: z.string().trim().max(300).optional() }).strict();
export const rejectTokenRequestSchema = z.object({ reason: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500) }).strict();

export type CreateTokenRequestBody = z.infer<typeof createTokenRequestSchema>;
export type AdminTokenRequestsQuery = z.infer<typeof adminTokenRequestsQuery>;
