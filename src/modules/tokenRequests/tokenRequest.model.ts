import { Schema, model, type Types } from 'mongoose';

export const TOKEN_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type TokenRequestStatus = (typeof TOKEN_REQUEST_STATUSES)[number];

/**
 * A player asking for play tokens after paying by QR. The payment screenshot is stored separately
 * from list responses and is checked by an admin before the wallet is credited.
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
  paymentProof: Buffer | null;
  paymentProofMimeType: string | null;
  paymentProofUploadedAt: Date | null;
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
    paymentProof: { type: Schema.Types.Buffer, default: null, select: false },
    paymentProofMimeType: { type: String, default: null },
    paymentProofUploadedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'token_requests' },
);

schema.index({ userId: 1, _id: -1 });
schema.index({ status: 1, _id: -1 });
// One open request per player; the service checks first, this catches two at once.
schema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'one_pending_per_user' });

export const TokenRequest = model<ITokenRequest>('TokenRequest', schema);
