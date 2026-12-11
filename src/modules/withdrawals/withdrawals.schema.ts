import { Types } from 'mongoose';
import { z } from 'zod';
import { WITHDRAWAL_STATUSES } from './withdrawal.model.js';

export const WITHDRAWAL_MIN = 10_00;
export const WITHDRAWAL_MAX = 100_000_00;

const objectId = z.string().refine((value) => Types.ObjectId.isValid(value), 'invalid id');

export const createWithdrawalSchema = z.object({
  amount: z.number().int().min(WITHDRAWAL_MIN, 'Withdraw at least 10 tokens').max(WITHDRAWAL_MAX, 'Withdraw at most 100,000 tokens').refine((value) => value % 100 === 0, 'Withdraw whole tokens'),
  payoutMethod: z.enum(['UPI', 'BANK']),
  payoutDetails: z.string().trim().min(4).max(200),
  note: z.string().trim().max(300).default(''),
}).strict();

export const adminWithdrawalsQuerySchema = z.object({
  status: z.enum(WITHDRAWAL_STATUSES).optional(),
  userId: objectId.optional(),
  cursor: objectId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

export const decideWithdrawalSchema = z.object({
  reason: z.string().trim().min(5, 'Give a reason (at least 5 characters)').max(500),
  payoutReference: z.string().trim().max(120).optional(),
}).strict();

export type CreateWithdrawalBody = z.infer<typeof createWithdrawalSchema>;
export type AdminWithdrawalsQuery = z.infer<typeof adminWithdrawalsQuerySchema>;
export type DecideWithdrawalBody = z.infer<typeof decideWithdrawalSchema>;
