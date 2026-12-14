import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fromWhatsappAddress, maskPhone, normalizePhone } from '../../utils/phone.js';
import { isValidTwilioSignature, TwilioClient, TwilioError, twilioSignature } from './twilio.client.js';

const SID = `AC${'a'.repeat(32)}`;
const TOKEN = 'auth-token-0123456789abcdef';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A fetch that answers from a script and records what it was asked. */
function scriptedFetch(answers: Array<{ status: number; body: unknown } | Error>) {
  const calls: Call[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined });
    const next = answers.shift() ?? { status: 500, body: {} };
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } }));
  };
  return { fetchImpl: impl, calls };
}

const clientWith = (f: ReturnType<typeof scriptedFetch>, extra: { apiKeySid?: string; apiKeySecret?: string } = {}) =>
  new TwilioClient({ accountSid: SID, authToken: TOKEN, timeoutMs: 1000, fetchImpl: f.fetchImpl, ...extra });

describe('phone numbers', () => {
  it('turns what people type into E.164', () => {
    expect(normalizePhone('98765 43210')).toBe('+919876543210');
    expect(normalizePhone('+91 (98765) 43210')).toBe('+919876543210');
    expect(normalizePhone('098765-43210')).toBe('+919876543210');
    expect(normalizePhone('0091 98765 43210')).toBe('+919876543210');
    expect(normalizePhone('+1 415.523.8886')).toBe('+14155238886');
  });

  it('refuses what cannot be a WhatsApp number', () => {
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('+91 12345 67890')).toBeNull(); // Indian mobiles start 6-9
    expect(normalizePhone('98765abc10')).toBeNull();
    expect(normalizePhone('+0 98765 43210')).toBeNull();
  });

  it('masks numbers and reads WhatsApp addresses', () => {
    expect(maskPhone('+919876543210')).toBe('+91 98•••••210');
    expect(fromWhatsappAddress('whatsapp:+14155238886')).toBe('+14155238886');
    expect(fromWhatsappAddress('+14155238886')).toBeNull();
    expect(fromWhatsappAddress(undefined)).toBeNull();
  });
});

describe('Twilio webhook signatures', () => {
  const url = 'https://api.example.test/api/webhooks/twilio/whatsapp/inbound';
  const params = { From: 'whatsapp:+919876543210', To: 'whatsapp:+14155238886', Body: 'STOP' };

  it('signs the URL plus the sorted parameters with HMAC-SHA1', () => {
    const expected = createHmac('sha1', TOKEN).update(`${url}BodySTOPFrom${params.From}To${params.To}`).digest('base64');
    expect(twilioSignature(TOKEN, url, params)).toBe(expected);
    expect(twilioSignature(TOKEN, url, { To: params.To, Body: params.Body, From: params.From })).toBe(expected);
  });

  it('accepts only an exact match', () => {
    const sig = twilioSignature(TOKEN, url, params);
    expect(isValidTwilioSignature(TOKEN, url, params, sig)).toBe(true);
    expect(isValidTwilioSignature(TOKEN, url, { ...params, Body: 'START' }, sig)).toBe(false);
    expect(isValidTwilioSignature(TOKEN, `${url}?x=1`, params, sig)).toBe(false);
    expect(isValidTwilioSignature('another-token-0123456789', url, params, sig)).toBe(false);
    expect(isValidTwilioSignature(TOKEN, url, params, undefined)).toBe(false);
    expect(isValidTwilioSignature(TOKEN, url, params, 'short')).toBe(false);
  });
});

describe('Twilio REST client', () => {
  it('sends a WhatsApp message as form data with basic auth', async () => {
    const f = scriptedFetch([{ status: 201, body: { sid: 'SM1', status: 'queued', error_code: null, error_message: null } }]);
    const state = await clientWith(f).sendMessage({ to: 'whatsapp:+919876543210', from: 'whatsapp:+14155238886', body: 'Hi', statusCallback: 'https://api.example.test/cb' });
    expect(state).toEqual({ sid: 'SM1', status: 'queued', errorCode: null, errorMessage: null });
    const call = f.calls[0];
    expect(call?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(call?.method).toBe('POST');
    expect(call?.headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
    expect(Object.fromEntries(new URLSearchParams(call?.body))).toEqual({
      To: 'whatsapp:+919876543210',
      From: 'whatsapp:+14155238886',
      Body: 'Hi',
      StatusCallback: 'https://api.example.test/cb',
    });
  });

  it('sends a template with its variables, and prefers an API key when there is one', async () => {
    const f = scriptedFetch([{ status: 201, body: { sid: 'SM2', status: 'accepted' } }]);
    const key = `SK${'b'.repeat(32)}`;
    await clientWith(f, { apiKeySid: key, apiKeySecret: 'api-key-secret-0123456789' }).sendMessage({
      to: 'whatsapp:+919876543210',
      messagingServiceSid: `MG${'c'.repeat(32)}`,
      contentSid: 'HX1',
      contentVariables: { 1: '123456' },
    });
    const call = f.calls[0];
    expect(call?.headers.Authorization).toBe(`Basic ${Buffer.from(`${key}:api-key-secret-0123456789`).toString('base64')}`);
    const form = Object.fromEntries(new URLSearchParams(call?.body));
    expect(form).toEqual({ To: 'whatsapp:+919876543210', MessagingServiceSid: `MG${'c'.repeat(32)}`, ContentSid: 'HX1', ContentVariables: '{"1":"123456"}' });
  });

  it('turns Twilio errors into kinds the app can act on', async () => {
    const f = scriptedFetch([
      { status: 400, body: { code: 63015, message: 'Channel Sandbox can only send messages to phone numbers that have joined the Sandbox' } },
      { status: 401, body: { code: 20003, message: 'Authenticate' } },
      { status: 429, body: { code: 20429, message: 'Too Many Requests' } },
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    ]);
    const c = clientWith(f);
    const send = () => c.sendMessage({ to: 'whatsapp:+919876543210', from: 'whatsapp:+14155238886', body: 'x' });
    const kinds: Array<[string, boolean]> = [];
    for (let i = 0; i < 4; i += 1) {
      const err = await send().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TwilioError);
      kinds.push([(err as TwilioError).kind, (err as TwilioError).permanent]);
    }
    expect(kinds).toEqual([
      ['not_joined', true],
      ['auth', true],
      ['rate_limited', false],
      ['timeout', false],
    ]);
  });

  it('pages through content templates and reads approval states', async () => {
    const next = 'https://content.twilio.com/v1/Content?PageSize=100&Page=1&PageToken=PT1';
    const f = scriptedFetch([
      { status: 200, body: { contents: [{ sid: 'HX1', friendly_name: 'gamb_login_code', language: 'en', types: {} }], meta: { next_page_url: next } } },
      { status: 200, body: { contents: [{ sid: 'HX2', friendly_name: 'gamb_match_reminder', language: 'en', types: {} }], meta: { next_page_url: null } } },
      { status: 200, body: { whatsapp: { status: 'APPROVED', category: 'UTILITY' } } },
      { status: 200, body: { whatsapp: { status: 'rejected', category: 'MARKETING', rejection_reason: 'Promotional content' } } },
    ]);
    const c = clientWith(f);
    expect((await c.listContent()).map((x) => x.friendlyName)).toEqual(['gamb_login_code', 'gamb_match_reminder']);
    expect(f.calls[1]?.url).toBe(next);
    expect(await c.approvalStatus('HX2')).toEqual({ status: 'approved', category: 'UTILITY', rejectionReason: null });
    expect(await c.approvalStatus('HX3')).toEqual({ status: 'rejected', category: 'MARKETING', rejectionReason: 'Promotional content' });
    expect(f.calls[2]?.url).toBe('https://content.twilio.com/v1/Content/HX2/ApprovalRequests');
  });

  it('creates a template and submits it for WhatsApp approval as JSON', async () => {
    const f = scriptedFetch([
      { status: 201, body: { sid: 'HX9' } },
      { status: 201, body: { name: 'gamb_daily_bonus', category: 'MARKETING', status: 'received' } },
    ]);
    const c = clientWith(f);
    const body = { friendly_name: 'gamb_daily_bonus', language: 'en', variables: { 1: '100' }, types: { 'twilio/text': { body: 'Bonus {{1}}' } } };
    expect(await c.createContent(body)).toEqual({ sid: 'HX9' });
    expect(f.calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(f.calls[0]?.body ?? '')).toEqual(body);
    expect(await c.submitApproval('HX9', 'gamb_daily_bonus', 'MARKETING')).toEqual({ status: 'received', category: 'MARKETING', rejectionReason: null });
    expect(f.calls[1]?.url).toBe('https://content.twilio.com/v1/Content/HX9/ApprovalRequests/whatsapp');
    expect(JSON.parse(f.calls[1]?.body ?? '')).toEqual({ name: 'gamb_daily_bonus', category: 'MARKETING' });
  });
});
