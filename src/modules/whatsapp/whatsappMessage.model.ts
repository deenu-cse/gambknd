import { Schema, model, type Types } from 'mongoose';

export const WA_KINDS = ['otp', 'linked', 'security', 'match_reminder', 'match_results', 'bonus', 'test'] as const;
export type WaKind = (typeof WA_KINDS)[number];

/** Twilio's message states, plus `sending` (claimed, not yet accepted) and `skipped` (not sent, by rule). */
export const WA_STATUSES = ['sending', 'queued', 'sent', 'delivered', 'read', 'failed', 'undelivered', 'skipped'] as const;
export type WaStatus = (typeof WA_STATUSES)[number];

/** Status callbacks can arrive out of order: a status only replaces one with a lower rank. */
export const WA_STATUS_RANK: Record<WaStatus, number> = { sending: 0, skipped: 0, queued: 1, sent: 2, delivered: 3, read: 4, failed: 5, undelivered: 5 };

/**
 * One outgoing WhatsApp message. Never holds the text or a login code: kind, recipient and
 * delivery state only. Kept 30 days for the admin's delivery view.
 */
export interface IWhatsAppMessage {
  _id: Types.ObjectId;
  userId: Types.ObjectId | null;
  /** E.164 */
  to: string;
  kind: WaKind;
  status: WaStatus;
  /** How it went out: an approved Content template, a free-form message, or the sandbox's built-in OTP template. */
  via: 'template' | 'freeform' | 'sandbox_template' | null;
  providerSid: string | null;
  errorCode: number | null;
  error: string | null;
  /** One message per event, e.g. `reminder:<match>:<user>`. */
  dedupeKey: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IWhatsAppMessage>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    to: { type: String, required: true },
    kind: { type: String, enum: WA_KINDS, required: true },
    status: { type: String, enum: WA_STATUSES, required: true },
    via: { type: String, enum: ['template', 'freeform', 'sandbox_template', null], default: null },
    providerSid: { type: String, default: null },
    errorCode: { type: Number, default: null },
    error: { type: String, default: null, maxlength: 300 },
    dedupeKey: { type: String, default: null },
  },
  { timestamps: true, collection: 'whatsapp_messages' },
);
schema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
schema.index({ providerSid: 1 }, { partialFilterExpression: { providerSid: { $type: 'string' } } });
// Also serves the newest-first admin list.
schema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export const WhatsAppMessage = model<IWhatsAppMessage>('WhatsAppMessage', schema);
