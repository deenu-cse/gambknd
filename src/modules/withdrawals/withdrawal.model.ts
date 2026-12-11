import { Schema, model, type Types } from 'mongoose';

export const WITHDRAWAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];
export type PayoutMethod = 'UPI' | 'BANK';

export interface IWithdrawal {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  amount: number;
  payoutMethod: PayoutMethod;
  payoutDetails: string;
  note: string;
  status: WithdrawalStatus;
  reason: string | null;
  payoutReference: string | null;
  decidedBy: Types.ObjectId | null;
  decidedAt: Date | null;
  txnId: string;
  payoutTxnId: string | null;
  refundTxnId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IWithdrawal>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true, min: 1 },
    payoutMethod: { type: String, enum: ['UPI', 'BANK'], required: true },
    payoutDetails: { type: String, required: true, maxlength: 200 },
    note: { type: String, default: '', maxlength: 300 },
    status: { type: String, enum: WITHDRAWAL_STATUSES, default: 'PENDING' },
    reason: { type: String, default: null, maxlength: 500 },
    payoutReference: { type: String, default: null, maxlength: 120 },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    decidedAt: { type: Date, default: null },
    txnId: { type: String, required: true },
    payoutTxnId: { type: String, default: null },
    refundTxnId: { type: String, default: null },
  },
  { timestamps: true, collection: 'withdrawals' },
);

schema.index({ userId: 1, _id: -1 });
schema.index({ status: 1, _id: 1 });
schema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'one_pending_withdrawal_per_user' });

export const Withdrawal = model<IWithdrawal>('Withdrawal', schema);
