import { createHmac } from 'node:crypto';
import { safeEqual } from '../../utils/crypto.js';

/**
 * Minimal Twilio REST client: Messages (2010-04-01 API) and Content (templates + WhatsApp
 * approval). Plain fetch, no SDK. Credentials never appear in errors or logs.
 */

export type TwilioErrorKind = 'not_joined' | 'window_closed' | 'bad_number' | 'auth' | 'rate_limited' | 'timeout' | 'other';

/** Twilio error codes we act on. https://www.twilio.com/docs/api/errors */
const KIND_BY_CODE: Record<number, TwilioErrorKind> = {
  63015: 'not_joined', // sandbox: the recipient hasn't sent the join code (or it expired)
  63016: 'window_closed', // free-form message outside the 24-hour customer service window
  63003: 'bad_number', // channel could not find the To address (not on WhatsApp)
  63024: 'bad_number', // invalid message recipient
  21211: 'bad_number', // invalid To number
  21614: 'bad_number',
  20003: 'auth', // authentication failed
  20005: 'auth',
  20429: 'rate_limited',
  63018: 'rate_limited',
};

export class TwilioError extends Error {
  constructor(
    message: string,
    readonly kind: TwilioErrorKind,
    readonly code: number | null,
    readonly httpStatus: number | null,
  ) {
    super(message);
    this.name = 'TwilioError';
  }

  static fromCode(code: number | null, message: string, httpStatus: number | null = null): TwilioError {
    const kind = code !== null ? (KIND_BY_CODE[code] ?? (httpStatus === 401 ? 'auth' : 'other')) : httpStatus === 401 ? 'auth' : 'other';
    return new TwilioError(message, kind, code, httpStatus);
  }

  /** Retrying can't help: the recipient, the window or our credentials are the problem. */
  get permanent(): boolean {
    return this.kind === 'not_joined' || this.kind === 'window_closed' || this.kind === 'bad_number' || this.kind === 'auth';
  }
}

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  apiKeySid?: string;
  apiKeySecret?: string;
  timeoutMs: number;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

export interface SendMessageInput {
  /** whatsapp:+E164 */
  to: string;
  /** whatsapp:+E164. Optional when a Messaging Service is given. */
  from?: string;
  messagingServiceSid?: string;
  body?: string;
  contentSid?: string;
  contentVariables?: Record<string, string>;
  statusCallback?: string;
}

export interface MessageState {
  sid: string;
  status: string;
  errorCode: number | null;
  errorMessage: string | null;
}

export interface ContentItem {
  sid: string;
  friendlyName: string;
  language: string;
  types: Record<string, unknown>;
}

export type ApprovalStatus = 'unsubmitted' | 'received' | 'pending' | 'approved' | 'rejected' | 'paused' | 'disabled';

export interface ApprovalState {
  status: ApprovalStatus;
  category: string | null;
  rejectionReason: string | null;
}

const API = 'https://api.twilio.com/2010-04-01';
const CONTENT = 'https://content.twilio.com/v1';

export class TwilioClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: TwilioConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  private authHeader(): string {
    const user = this.cfg.apiKeySid && this.cfg.apiKeySecret ? `${this.cfg.apiKeySid}:${this.cfg.apiKeySecret}` : `${this.cfg.accountSid}:${this.cfg.authToken}`;
    return `Basic ${Buffer.from(user).toString('base64')}`;
  }

  private async request<T>(url: string, init: { method: string; form?: URLSearchParams; json?: unknown }): Promise<T> {
    const headers: Record<string, string> = { Authorization: this.authHeader(), Accept: 'application/json' };
    let body: string | undefined;
    if (init.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = init.form.toString();
    } else if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.json);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: init.method, headers, body, signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new TwilioError(timedOut ? 'Twilio did not answer in time' : 'Could not reach Twilio', timedOut ? 'timeout' : 'other', null, null);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const d = (data ?? {}) as { code?: number; message?: string };
      throw TwilioError.fromCode(typeof d.code === 'number' ? d.code : null, d.message ?? `Twilio returned HTTP ${res.status}`, res.status);
    }
    return data as T;
  }

  async sendMessage(input: SendMessageInput): Promise<MessageState> {
    const form = new URLSearchParams({ To: input.to });
    if (input.from) form.set('From', input.from);
    if (input.messagingServiceSid) form.set('MessagingServiceSid', input.messagingServiceSid);
    if (input.contentSid) {
      form.set('ContentSid', input.contentSid);
      if (input.contentVariables) form.set('ContentVariables', JSON.stringify(input.contentVariables));
    } else if (input.body !== undefined) {
      form.set('Body', input.body);
    }
    if (input.statusCallback) form.set('StatusCallback', input.statusCallback);
    const d = await this.request<{ sid: string; status: string; error_code: number | null; error_message: string | null }>(
      `${API}/Accounts/${this.cfg.accountSid}/Messages.json`,
      { method: 'POST', form },
    );
    return { sid: d.sid, status: d.status, errorCode: d.error_code ?? null, errorMessage: d.error_message ?? null };
  }

  async fetchMessage(sid: string): Promise<MessageState> {
    const d = await this.request<{ sid: string; status: string; error_code: number | null; error_message: string | null }>(
      `${API}/Accounts/${this.cfg.accountSid}/Messages/${encodeURIComponent(sid)}.json`,
      { method: 'GET' },
    );
    return { sid: d.sid, status: d.status, errorCode: d.error_code ?? null, errorMessage: d.error_message ?? null };
  }

  async listContent(): Promise<ContentItem[]> {
    const items: ContentItem[] = [];
    let url: string | null = `${CONTENT}/Content?PageSize=100`;
    for (let page = 0; url && page < 20; page += 1) {
      const d: { contents?: Array<{ sid: string; friendly_name: string; language: string; types: Record<string, unknown> }>; meta?: { next_page_url?: string | null } } =
        await this.request(url, { method: 'GET' });
      for (const c of d.contents ?? []) items.push({ sid: c.sid, friendlyName: c.friendly_name, language: c.language, types: c.types });
      url = d.meta?.next_page_url ?? null;
    }
    return items;
  }

  async createContent(body: { friendly_name: string; language: string; variables?: Record<string, string>; types: Record<string, unknown> }): Promise<{ sid: string }> {
    const d = await this.request<{ sid: string }>(`${CONTENT}/Content`, { method: 'POST', json: body });
    return { sid: d.sid };
  }

  async approvalStatus(contentSid: string): Promise<ApprovalState> {
    const d = await this.request<{ whatsapp?: { status?: string; category?: string; rejection_reason?: string } }>(
      `${CONTENT}/Content/${encodeURIComponent(contentSid)}/ApprovalRequests`,
      { method: 'GET' },
    );
    const status = (d.whatsapp?.status ?? 'unsubmitted').toLowerCase() as ApprovalStatus;
    return { status, category: d.whatsapp?.category ?? null, rejectionReason: d.whatsapp?.rejection_reason || null };
  }

  async submitApproval(contentSid: string, name: string, category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION'): Promise<ApprovalState> {
    const d = await this.request<{ status?: string; category?: string; rejection_reason?: string }>(
      `${CONTENT}/Content/${encodeURIComponent(contentSid)}/ApprovalRequests/whatsapp`,
      { method: 'POST', json: { name, category } },
    );
    return { status: (d.status ?? 'received').toLowerCase() as ApprovalStatus, category: d.category ?? category, rejectionReason: d.rejection_reason || null };
  }
}

/**
 * Twilio's webhook signature: HMAC-SHA1 (auth token) over the full URL followed by every POST
 * parameter, sorted by name, as name+value. https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
const paramText = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export function twilioSignature(authToken: string, url: string, params: Record<string, unknown>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (Array.isArray(value)) {
      for (const v of (value as unknown[]).map(paramText).sort()) data += key + v;
    } else {
      data += key + paramText(value);
    }
  }
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}

export function isValidTwilioSignature(authToken: string, url: string, params: Record<string, unknown>, signature: string | undefined): boolean {
  if (!signature) return false;
  return safeEqual(twilioSignature(authToken, url, params), signature);
}
