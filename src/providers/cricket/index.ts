import { env } from '../../config/env.js';
import { getRedis } from '../../config/redis.js';
import type { CricketProvider } from './adapter.js';
import { CricApiClient } from './live/cricapi.client.js';
import { HitBudget } from './live/hitBudget.js';
import { LiveProvider } from './live/liveProvider.js';
import { SportmonksClient } from './live/sportmonks.client.js';
import { SportmonksProvider } from './live/sportmonksProvider.js';
import { isSmId } from './normalizers/sportmonks.js';
import { ReplayProvider } from './replay/replayProvider.js';
import { ReplaySessionStore } from './replay/sessions.js';

export type { CricketProvider } from './adapter.js';
export { ProviderError } from './adapter.js';

export type LiveProviderName = 'sportmonks' | 'cricapi';

let budget: HitBudget | undefined;
let client: CricApiClient | undefined;
let cricapi: LiveProvider | undefined;
let smClient: SportmonksClient | undefined;
let sportmonks: SportmonksProvider | undefined;
let replay: ReplayProvider | undefined;
let store: ReplaySessionStore | undefined;

export function getHitBudget(): HitBudget {
  budget ??= new HitBudget(getRedis(), env.CRICAPI_DAILY_HIT_LIMIT, env.CRICAPI_RESERVED_HITS);
  return budget;
}

export function getReplayStore(): ReplaySessionStore {
  store ??= new ReplaySessionStore(getRedis());
  return store;
}

export function getReplayProvider(): ReplayProvider {
  replay ??= new ReplayProvider(getReplayStore());
  return replay;
}

/** Which live feed this server uses: Sportmonks when its token is set (unless forced), else CricAPI. */
export function liveProviderName(): LiveProviderName | null {
  const sm = Boolean(env.SPORTMONKS_API_TOKEN);
  const ca = Boolean(env.CRICAPI_KEY);
  switch (env.LIVE_DATA_PROVIDER) {
    case 'sportmonks':
      return sm ? 'sportmonks' : null;
    case 'cricapi':
      return ca ? 'cricapi' : null;
    default:
      return sm ? 'sportmonks' : ca ? 'cricapi' : null;
  }
}

export function liveConfigured(): boolean {
  return liveProviderName() !== null;
}

/** null when no CRICAPI_KEY is configured. */
export function getCricApiProvider(): LiveProvider | null {
  if (!env.CRICAPI_KEY) return null;
  client ??= new CricApiClient({ baseUrl: env.CRICAPI_BASE_URL, apiKey: env.CRICAPI_KEY, timeoutMs: env.CRICAPI_TIMEOUT_MS, budget: getHitBudget() });
  cricapi ??= new LiveProvider(client, { ballByBall: env.CRICAPI_BBB_ENABLED, scorecard: env.CRICAPI_SCORECARD_ENABLED });
  return cricapi;
}

/** null when no SPORTMONKS_API_TOKEN is configured. */
export function getSportmonksProvider(): SportmonksProvider | null {
  if (!env.SPORTMONKS_API_TOKEN) return null;
  smClient ??= new SportmonksClient({ baseUrl: env.SPORTMONKS_BASE_URL, token: env.SPORTMONKS_API_TOKEN, timeoutMs: env.SPORTMONKS_TIMEOUT_MS, redis: getRedis() });
  sportmonks ??= new SportmonksProvider(smClient);
  return sportmonks;
}

/** The active live feed, or null when none is configured: live polling is then simply off. */
export function getLiveProvider(): CricketProvider | null {
  const name = liveProviderName();
  if (name === 'sportmonks') return getSportmonksProvider();
  if (name === 'cricapi') return getCricApiProvider();
  return null;
}

export function getLiveClientStatus(): CricApiClient['breakerStatus'] | null {
  return liveProviderName() === 'sportmonks' ? (smClient?.breakerStatus ?? null) : (client?.breakerStatus ?? null);
}

/**
 * Mongo filter that hides unfinished matches from the live feed this server no longer polls
 * (e.g. CricAPI fixtures after switching to Sportmonks): nothing would ever update them.
 * Finished ones stay visible as history.
 */
export function activeFeedFilter(): Record<string, unknown> {
  const name = liveProviderName();
  if (!name) return {};
  const otherFeed = name === 'sportmonks' ? { $not: /^sm:/ } : /^sm:/;
  return { $nor: [{ source: 'live', 'providerRef.id': otherFeed, status: { $nin: ['COMPLETED', 'ABANDONED', 'NO_RESULT'] } }] };
}

/**
 * Provider that owns a stored match or player. Sportmonks ids carry an "sm:" prefix, so a match
 * stored from one live feed keeps going to that feed even after the server switches to the other.
 */
export function providerFor(source: 'live' | 'replay', providerId?: string): CricketProvider | null {
  if (source === 'replay') return getReplayProvider();
  if (providerId === undefined) return getLiveProvider();
  return isSmId(providerId) ? getSportmonksProvider() : getCricApiProvider();
}
