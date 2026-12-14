import { inject } from 'vitest';

// Runs before each test file imports app code, so config/env.ts parses these values.
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = inject('mongoUri');
process.env.REDIS_URL = inject('redisUrl');
process.env.JWT_ACCESS_SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.TOTP_ENC_KEY = 'a'.repeat(64);
// supertest talks plain http, and its cookie jar won't send Secure cookies over http.
process.env.COOKIE_SECURE = 'false';
process.env.REFRESH_REUSE_GRACE_SEC = '0';
process.env.LOGIN_MAX_FAILURES = '5';
process.env.GOOGLE_CLIENT_ID = '';
process.env.SMTP_URL = '';
// Never reach a real cricket API from tests, whatever keys the developer's .env holds.
process.env.SPORTMONKS_API_TOKEN = '';
process.env.CRICAPI_KEY = '';
process.env.LIVE_DATA_PROVIDER = 'auto';
// Never reach Twilio either: tests plug in a fake client with setWhatsAppForTests().
process.env.WHATSAPP_MODE = 'off';
process.env.TWILIO_ACCOUNT_SID = '';
process.env.TWILIO_AUTH_TOKEN = '';
process.env.TWILIO_API_KEY_SID = '';
process.env.TWILIO_API_KEY_SECRET = '';
process.env.TWILIO_MESSAGING_SERVICE_SID = '';
process.env.TWILIO_SANDBOX_JOIN_CODE = 'join silver-tiger';
process.env.TWILIO_WHATSAPP_FROM = '+14155238886';
process.env.PUBLIC_API_URL = 'https://api.example.test';
process.env.APP_NAME = 'Gamb';
