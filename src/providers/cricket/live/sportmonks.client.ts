import type { Redis } from 'ioredis';
import type { ZodTypeAny, z } from 'zod';
import { logger } from '../../../config/logger.js';
import { ProviderError } from '../adapter.js';
import { CircuitBreaker, withRetry } from './resilience.js';

export interface SportmonksClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  /** Shared call counters, so the admin panel sees usage from every process. Optional in tests. */
  redis?: Redis;
  breaker?: CircuitBreaker;
  fetchImpl?: typeof fetch;
}

export interface SportmonksMeta {
  currentPage: number;
  lastPage: number;
}

export interface SportmonksUsage {
  callsThisHour: number;
  byEndpoint: Record<string, number>;
  rateLimit: { limit: number; remaining: number; at: Date } | null;
  /** Circuit state of the process that polls (the worker), as of its last call. */
  circuit: CircuitBreaker['status'] | null;
}

const USAGE_TTL_SEC = 2 * 3600;
const hourKey = (now = new Date()) => `sm:usage:${now.toISOString().slice(0, 13)}`;
const RATE_KEY = 'sm:ratelimit';
const BREAKER_KEY = 'sm:breaker';

/** First path segment, so "fixtures/123" and "fixtures" count against the same Sportmonks endpoint. */
const endpointOf = (path: string) => path.split('/')[0] ?? path;

/**
 * Thin, defensive HTTP client for Sportmonks Cricket API v2. The token travels in the query string,
 * so URLs are never logged and error messages carry only the endpoint name.
 */
export class SportmonksClient {
  private readonly breaker: CircuitBreaker;
  private readonly fetchImpl: typeof fetch;
  private lastRate: SportmonksUsage['rateLimit'] = null;
  /** Sportmonks limits each endpoint separately (per hour), so remember each one's window. */
  private readonly rates = new Map<string, { limit: number; remaining: number; at: Date }>();

  constructor(private readonly opts: SportmonksClientOptions) {
    this.breaker = opts.breaker ?? new CircuitBreaker(5, 30_000);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get breakerStatus(): CircuitBreaker['status'] {
    return this.breaker.status;
  }

  /** Requests left in the provider's current window, as it last reported. */
  get rateRemaining(): number | null {
    return this.lastRate?.remaining ?? null;
  }

  /** Hourly limit and calls left for one endpoint ("livescores", "fixtures", …), once seen. */
  rateFor(endpoint: string): { limit: number; remaining: number } | null {
    return this.rates.get(endpoint) ?? null;
  }

  async get<S extends ZodTypeAny>(path: string, params: Record<string, string | number>, dataSchema: S): Promise<{ data: z.infer<S>; meta: SportmonksMeta | null }> {
    const endpoint = endpointOf(path);
    const started = Date.now();
    let body: { data: unknown; meta?: unknown };
    try {
      body = await this.breaker.exec(() =>
        withRetry(() => this.fetchOnce(path, params), {
          retries: 2,
          baseDelayMs: 250,
          maxDelayMs: 2_000,
          isRetryable: (err) => err instanceof ProviderError && err.retryable,
        }),
      );
    } finally {
      await this.saveBreaker();
    }
    const parsed = dataSchema.safeParse(body.data);
    if (!parsed.success) {
      logger.warn({ endpoint, issues: parsed.error.issues.slice(0, 5) }, 'sportmonks payload failed validation');
      throw new ProviderError('BAD_RESPONSE', `${endpoint}: payload failed validation`);
    }
    const m = body.meta as { current_page?: number; last_page?: number } | undefined;
    logger.debug({ endpoint, ms: Date.now() - started, remaining: this.lastRate?.remaining }, 'sportmonks call ok');
    return { data: parsed.data as z.infer<S>, meta: m?.current_page ? { currentPage: m.current_page, lastPage: m.last_page ?? m.current_page } : null };
  }

  private async saveBreaker(): Promise<void> {
    try {
      await this.opts.redis?.set(BREAKER_KEY, JSON.stringify(this.breaker.status), 'EX', USAGE_TTL_SEC);
    } catch {
      // Dashboard only.
    }
  }

  private async count(endpoint: string): Promise<void> {
    const redis = this.opts.redis;
    if (!redis) return;
    try {
      const key = hourKey();
      await redis.multi().hincrby(key, endpoint, 1).expire(key, USAGE_TTL_SEC).exec();
      if (this.lastRate) await redis.set(RATE_KEY, JSON.stringify(this.lastRate), 'EX', USAGE_TTL_SEC);
    } catch {
      // Counters are for the dashboard only; never fail a data call over them.
    }
  }

  private async fetchOnce(path: string, params: Record<string, string | number>): Promise<{ data: unknown; meta?: unknown }> {
    const endpoint = endpointOf(path);
    const url = new URL(`${this.opts.baseUrl.replace(/\/$/, '')}/${path}`);
    url.searchParams.set('api_token', this.opts.token);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const res = await this.fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      const limit = Number(res.headers.get('x-ratelimit-limit'));
      const remaining = Number(res.headers.get('x-ratelimit-remaining'));
      if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
        this.lastRate = { limit, remaining, at: new Date() };
        this.rates.set(endpoint, this.lastRate);
      }
      await this.count(endpoint);

      if (res.status === 429) throw new ProviderError('BUDGET_EXHAUSTED', `${endpoint}: rate limited`);
      if (res.status >= 500) throw new ProviderError('UNAVAILABLE', `${endpoint}: HTTP ${res.status}`, true);
      if (res.status === 401 || res.status === 403) throw new ProviderError('BAD_RESPONSE', `${endpoint}: token rejected (HTTP ${res.status})`);
      if (res.status === 404) throw new ProviderError('NOT_FOUND', `${endpoint}: not found or not in this subscription`);
      if (!res.ok) throw new ProviderError('BAD_RESPONSE', `${endpoint}: HTTP ${res.status}`);
      const json = (await res.json()) as { data?: unknown; meta?: unknown; status?: string };
      if (json.status === 'error' || !('data' in json)) throw new ProviderError('BAD_RESPONSE', `${endpoint}: error envelope`);
      return { data: json.data, meta: json.meta };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const aborted = err instanceof Error && err.name === 'AbortError';
      throw new ProviderError('UNAVAILABLE', `${endpoint}: ${aborted ? 'timeout' : 'network error'}`, true);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Calls made this hour (all processes) and the provider's last reported rate window. */
export async function readSportmonksUsage(redis: Redis): Promise<SportmonksUsage> {
  const [counts, rate, breaker] = await Promise.all([redis.hgetall(hourKey()), redis.get(RATE_KEY), redis.get(BREAKER_KEY)]);
  const byEndpoint = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)]));
  let rateLimit: SportmonksUsage['rateLimit'] = null;
  if (rate) {
    try {
      const r = JSON.parse(rate) as { limit: number; remaining: number; at: string };
      rateLimit = { limit: r.limit, remaining: r.remaining, at: new Date(r.at) };
    } catch {
      rateLimit = null;
    }
  }
  let circuit: SportmonksUsage['circuit'] = null;
  try {
    circuit = breaker ? (JSON.parse(breaker) as CircuitBreaker['status']) : null;
  } catch {
    circuit = null;
  }
  return { callsThisHour: Object.values(byEndpoint).reduce((s, n) => s + n, 0), byEndpoint, rateLimit, circuit };
}
