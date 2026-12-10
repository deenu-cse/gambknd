import { Schema, model, type Types } from 'mongoose';

export const TOKEN_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type TokenRequestStatus = (typeof TOKEN_REQUEST_STATUSES)[number];

/**
 * A player asking the team for more play tokens. Tokens are free: approving one credits the
 * wallet through the ledger (ADMIN_CREDIT), the same as a manual credit, and nothing is paid.
 */
export interface ITokenRequest {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  /** Minor units. */
  amount: number;
  note: string;
  status: TokenRequestStatus;
  decidedBy: Types.ObjectId | null;
  decidedAt: Date | null;
  /** Shown to the player: why it was rejected, or the team's note on an approval. */
  reason: string | null;
  txnId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<ITokenRequest>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    amount: { type: Number, required: true, min: 1 },
    note: { type: String, default: '', maxlength: 300 },
    status: { type: String, enum: TOKEN_REQUEST_STATUSES, default: 'PENDING' },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    decidedAt: { type: Date, default: null },
    reason: { type: String, default: null, maxlength: 500 },
    txnId: { type: String, default: null },
  },
  { timestamps: true, collection: 'token_requests' },
);

schema.index({ userId: 1, _id: -1 });
schema.index({ status: 1, _id: -1 });
// One open request per player; the service checks first, this catches two at once.
schema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'one_pending_per_user' });

export const TokenRequest = model<ITokenRequest>('TokenRequest', schema);
