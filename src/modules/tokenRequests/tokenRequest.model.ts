import { Schema, model, type Types } from 'mongoose';

export const TOKEN_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type TokenRequestStatus = (typeof TOKEN_REQUEST_STATUSES)[number];
export const TOKEN_PAYMENT_METHODS = ['QR', 'UPI', 'BANK'] as const;
export type TokenPaymentMethod = (typeof TOKEN_PAYMENT_METHODS)[number];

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
  paymentMethod: TokenPaymentMethod;
  utr: string | null;
  utrNormalized: string | null;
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
    paymentMethod: { type: String, enum: TOKEN_PAYMENT_METHODS, required: true },
    utr: { type: String, default: null, maxlength: 40 },
    utrNormalized: { type: String, default: null, maxlength: 40 },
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
schema.index({ utrNormalized: 1 }, { unique: true, partialFilterExpression: { utrNormalized: { $type: 'string' } }, name: 'unique_payment_utr' });
// One open request per player; the service checks first, this catches two at once.
schema.index({ userId: 1 }, { unique: true, partialFilterExpression: { status: 'PENDING' }, name: 'one_pending_per_user' });

export const TokenRequest = model<ITokenRequest>('TokenRequest', schema);
