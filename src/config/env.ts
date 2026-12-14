import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const csv = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));

/** An unset or empty variable is absent, so `KEY=` in .env behaves like a missing key. */
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.string().default('loopback'),

  MONGO_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, 'must be a mongodb:// URI'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must be a redis:// URI'),

  CORS_ORIGINS: csv.default('http://localhost:3000,http://localhost:3001'),
  USER_APP_URL: z.string().url().default('http://localhost:3000'),
  ADMIN_APP_URL: z.string().url().default('http://localhost:3001'),

  JWT_ACCESS_SECRET: z.string().min(32, 'use at least 32 random characters'),
  JWT_ACCESS_TTL_SEC: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(14),
  ADMIN_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  REFRESH_REUSE_GRACE_SEC: z.coerce.number().int().min(0).max(60).default(10),
  COOKIE_SECURE: bool.default('true'),
  COOKIE_DOMAIN: z.string().optional(),

  LOGIN_MAX_FAILURES: z.coerce.number().int().min(1).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).default(15),

  GOOGLE_CLIENT_ID: z.string().optional(),
  // 32 bytes hex — encrypts admin TOTP secrets at rest
  TOTP_ENC_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex chars (32 bytes)'),

  // ── Cricket data provider (docs/API_CONTRACT.md) ──
  CRICKET_PROVIDER: z.enum(['live', 'replay']).default('replay'),
  CRICAPI_KEY: z.string().optional(),
  CRICAPI_BASE_URL: z.string().url().default('https://api.cricapi.com/v1'),
  CRICAPI_DAILY_HIT_LIMIT: z.coerce.number().int().min(1).default(100),
  CRICAPI_RESERVED_HITS: z.coerce.number().int().min(0).default(15),
  CRICAPI_TIMEOUT_MS: z.coerce.number().int().min(1000).default(8000),
  CRICAPI_BBB_ENABLED: bool.default('true'),
  CRICAPI_SCORECARD_ENABLED: bool.default('true'),
  // Sportmonks Cricket v2: ball-by-ball for every league in the plan. Used for live data when the
  // token is set (LIVE_DATA_PROVIDER=auto), CricAPI otherwise.
  LIVE_DATA_PROVIDER: z.enum(['auto', 'sportmonks', 'cricapi']).default('auto'),
  SPORTMONKS_API_TOKEN: z.string().optional(),
  SPORTMONKS_BASE_URL: z.string().url().default('https://cricket.sportmonks.com/api/v2.0'),
  SPORTMONKS_TIMEOUT_MS: z.coerce.number().int().min(1000).default(8000),
  // Fastest poll while a match is in play. The poller also spreads calls over each endpoint's
  // hourly limit (read from the response headers), so a small plan polls less often by itself.
  SPORTMONKS_LIVE_POLL_MS: z.coerce.number().int().min(1000).default(3000),
  // When nothing is in play or about to start.
  SPORTMONKS_IDLE_POLL_MS: z.coerce.number().int().min(5000).default(300_000),
  SPORTMONKS_FIXTURE_SYNC_MS: z.coerce.number().int().min(60_000).default(30 * 60 * 1000),
  POLLER_TICK_MS: z.coerce.number().int().min(500).default(2000),
  LIVE_POLL_MIN_MS: z.coerce.number().int().min(1000).default(4000),
  UPCOMING_POLL_MS: z.coerce.number().int().min(10_000).default(300_000),
  FIXTURE_SYNC_MS: z.coerce.number().int().min(60_000).default(6 * 3600 * 1000),
  // 20s per ball: long enough that 4s in-play bet delays aren't overtaken by the next delivery.
  REPLAY_BALL_INTERVAL_MS: z.coerce.number().int().min(250).default(20_000),

  // ── WhatsApp through Twilio (docs/WHATSAPP.md) ──
  // off: no WhatsApp. sandbox: Twilio's shared test number; only people who sent the join code
  // get messages. live: your own WhatsApp sender with Content templates approved by WhatsApp.
  WHATSAPP_MODE: z.enum(['off', 'sandbox', 'live']).default('off'),
  TWILIO_ACCOUNT_SID: optional(z.string().regex(/^AC[0-9a-fA-F]{32}$/, 'must be the AC… account SID')),
  TWILIO_AUTH_TOKEN: optional(z.string().min(16)),
  // Optional API key pair for REST calls. Webhook signatures are always checked with the auth token.
  TWILIO_API_KEY_SID: optional(z.string().regex(/^SK[0-9a-fA-F]{32}$/, 'must be an SK… API key SID')),
  TWILIO_API_KEY_SECRET: optional(z.string().min(16)),
  // The WhatsApp number messages come from, E.164. Defaults to Twilio's shared sandbox number.
  TWILIO_WHATSAPP_FROM: z.string().regex(/^\+\d{8,15}$/, 'use E.164, e.g. +14155238886').default('+14155238886'),
  TWILIO_MESSAGING_SERVICE_SID: optional(z.string().regex(/^MG[0-9a-fA-F]{32}$/, 'must be an MG… Messaging Service SID')),
  // Shown to players in sandbox mode, e.g. "join silver-tiger" (Console > Messaging > Try WhatsApp).
  TWILIO_SANDBOX_JOIN_CODE: optional(z.string().trim().max(60)),
  TWILIO_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  // This API's public base URL, e.g. https://gambknd.onrender.com. Twilio signs webhooks against it.
  PUBLIC_API_URL: optional(z.string().url()),
  // Country code assumed for a 10-digit number typed without one.
  PHONE_DEFAULT_COUNTRY_CODE: z.string().regex(/^\d{1,3}$/).default('91'),
  APP_NAME: z.string().trim().min(2).max(20).default('Gamb'),

  // Only `npm run seed` reads these.
  SUPERADMIN_EMAIL: z.string().optional(),
  SUPERADMIN_PASSWORD: z.string().optional(),
  SEED_PASSWORD: z.string().optional(),

  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('Gamb <no-reply@gamb.local>'),
  MAIL_OUTBOX_DIR: z.string().default('.data/mail'),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // Logger depends on env, so report config errors directly. Only keys are printed, never values.
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    process.stderr.write(`Invalid environment configuration:\n${issues}\n`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
